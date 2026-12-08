import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { action, type Action } from '../action.js'
import { Lifetime } from '../lifetime.js'
import { matchWords, navigator, type Heard, type Verdict } from '../navigator.js'
import { Rolling } from '../rolling.js'
import { Router, type Screen } from '../router.js'
import { boxes, list, text, type View } from '../view.js'
import { fakeBridge } from './fake.js'
import { Glasses, MIC_SILENT_MS, OVERLAY_DIM, type Drawing } from './glasses.js'
import { SayError } from '../say.js'
import { Shell, type VoiceOptions } from './shell.js'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const settle = async (ms = 400) => void (await vi.advanceTimersByTimeAsync(ms))
const TURN_END = 'Error: Earshot: a listener of the end of a voice turn threw.'
const names = ['Ana', 'Ben', 'Cy']
const tone = (ms: number, loudness = 8_000) => {
  const samples = new Int16Array((16_000 * ms) / 1000)
  for (let at = 0; at < samples.length; at++) samples[at] = Math.round(loudness * Math.sin(at / 5))
  return new Uint8Array(samples.buffer)
}

function world(
  more: {
    home?: (parts: Parts) => Screen
    appActions?: () => Action[]
    voice?: VoiceOptions
    watch?: (event: Drawing) => void
    words?: { choose: string }
  } = {},
) {
  const ran: string[] = []
  const life = new Lifetime()
  const fake = fakeBridge()
  const glasses = new Glasses(life, fake.bridge, { watch: more.watch })
  const people = [...names]
  const open: Action = action({
    id: 'open',
    say: 'Open',
    risk: 'safe',
    targets: () => people.map(name => ({ id: name.toLowerCase(), say: name, value: name })),
    run: name => {
      ran.push(`open ${name}`)
      router.open({ id: 'person', view: () => text({ title: name, body: Array.from({ length: 30 }, (_, n) => `Line ${n}`).join('\n') }) })
    },
  })
  const refresh = action({ id: 'refresh', say: 'Refresh', risk: 'safe', run: () => void ran.push('refresh') })
  const rolling = new Rolling(life)
  for (const name of people) rolling.add(open, name.toLowerCase())
  const parts: Parts = { open, refresh, ran, people, rolling }
  const home = more.home?.(parts) ?? { id: 'people', actions: () => [open, refresh], view: () => list({ title: 'People', action: open }) }
  const router: Router = new Router({ home, actions: more.appActions })
  if (more.voice) more.voice.rolling ??= rolling
  const shell = new Shell(life, glasses, router, { voice: more.voice, ...(more.words ? { words: more.words } : {}) })
  const menu = () => fake.menuItems().map(item => item.name)
  const front = () => fake.overlay()
  const cursor = () =>
    fake
      .boxes()
      .find(box => box.name === 'cursor')
      ?.text.trim()
  return { ...parts, life, fake, glasses, router, shell, menu, front, cursor }
}

interface Parts {
  open: Action
  refresh: Action
  ran: string[]
  people: string[]
  rolling: Rolling
}

describe('drawing', () => {
  it('draws the screen an app opened from a field of a box it was asked for, never that box over it', async () => {
    const places: { router?: Router } = {}
    let armed = false
    const status = {
      id: 'status',
      x: 0,
      y: 0,
      w: 576,
      h: 27,
      get text() {
        if (!armed) return 'Idle'
        armed = false
        places.router?.open({ id: 'other', view: () => text({ body: 'Other' }) })
        return 'Left behind'
      },
    }
    const { fake, router, shell } = world({ home: () => ({ id: 'home', view: () => boxes([status]) }) })
    places.router = router
    await settle()
    expect(fake.lines()).toEqual(['Idle'])
    armed = true
    shell.redraw()
    await settle()
    expect(fake.lines()).toEqual(['Other'])
  })

  it('keeps the newer draw when the app, asked for a view, opens a screen and goes back before it answers', async () => {
    const places: { router?: Router } = {}
    let armed = false
    let body = 'Old'
    const { fake, router, shell } = world({
      home: () => ({
        id: 'home',
        view: () => {
          const then = body
          if (armed) {
            armed = false
            places.router?.open({ id: 'other', view: () => text({ body: 'Other' }) })
            body = 'New'
            places.router?.back()
          }
          return text({ body: then })
        },
      }),
    })
    places.router = router
    await settle()
    armed = true
    shell.redraw()
    await settle()
    expect(fake.lines()).toEqual(['New'])
  })

  it('keeps the newer draw when the app, asked for a view, has the shell draw again before it answers', async () => {
    const places: { shell?: Shell } = {}
    let armed = false
    let body = 'Old'
    const { fake, shell } = world({
      home: () => ({
        id: 'home',
        view: () => {
          const then = body
          if (armed) {
            armed = false
            body = 'New'
            places.shell?.redraw()
          }
          return text({ body: then })
        },
      }),
    })
    places.shell = shell
    await settle()
    armed = true
    shell.redraw()
    await settle()
    expect(fake.lines()).toEqual(['New'])
  })

  it('shows the page as bright and as whole as before once a notice is gone, though the router was closed with a redraw waiting', async () => {
    let body = Array.from({ length: 9 }, (_, at) => `Old ${at + 1}`).join('\n')
    const { fake, router, shell } = world({ home: () => ({ id: 'home', view: () => text({ body }) }) })
    const seen = () => fake.boxes().map(({ text: words, brightness }) => [words, brightness])
    await settle()
    const before = seen()
    shell.notice('Saved')
    await settle(100)
    expect(seen()).not.toEqual(before)
    body = 'New'
    shell.redraw()
    router.close()
    await settle()
    expect(fake.overlay()).toBe('Saved')
    await settle(4_000)
    expect([fake.overlay(), seen()]).toEqual(['', before])
  })

  it('runs nothing at a pick from the menu when finding its action replaces the screen', async () => {
    const places: { router?: Router } = {}
    let finding = false
    const { fake, ran, router } = world({
      home: ({ refresh }) => ({
        id: 'home',
        view: () => text({ body: 'Home' }),
        actions: () => {
          if (finding) places.router?.replace({ id: 'other', view: () => text({ body: 'Other' }), actions: () => [refresh] })
          finding = false
          return [refresh]
        },
      }),
    })
    places.router = router
    await settle()
    finding = true
    fake.pick('Refresh')
    await settle()
    expect([router.current.id, ran]).toEqual(['other', []])
  })

  it('runs nothing at a pick from the menu when finding its action opens another screen over this one', async () => {
    const places: { router?: Router } = {}
    let finding = false
    const { fake, ran, router } = world({
      home: ({ refresh }) => ({
        id: 'home',
        view: () => text({ body: 'Home' }),
        actions: () => {
          if (finding) places.router?.open({ id: 'other', view: () => text({ body: 'Other' }), actions: () => [refresh] })
          finding = false
          return [refresh]
        },
      }),
    })
    places.router = router
    await settle()
    finding = true
    fake.pick('Refresh')
    await settle()
    expect([router.current.id, ran]).toEqual(['other', []])
  })

  it('runs nothing when the app, asked whether an action jumps, closes the router', async () => {
    const places: { router?: Router } = {}
    const ran: string[] = []
    let closing = false
    const shut = action({
      id: 'shut',
      say: 'Shut',
      risk: 'safe',
      blocked: () => ((closing = true), null),
      run: () => void ran.push('shut'),
    })
    const { fake, router } = world({
      home: () => ({
        id: 'home',
        view: () => text({ body: 'Home' }),
        actions: () => {
          if (closing) places.router?.close()
          closing = false
          return [shut]
        },
      }),
    })
    places.router = router
    await settle()
    fake.pick('Shut')
    await settle()
    expect(ran).toEqual([])
  })

  it('runs nothing at a tap when the app, asked what the tap is bound to, replaces the screen', async () => {
    const places: { router?: Router } = {}
    let armed = false
    const { fake, ran, router } = world({
      home: ({ refresh }) => {
        const view = boxes([{ id: 'status', x: 0, y: 0, w: 576, h: 27, text: 'Ready' }])
        Object.defineProperty(view, 'on', {
          get: () => {
            if (armed) places.router?.replace({ id: 'other', view: () => text({ body: 'Other' }) })
            armed = false
            return { tap: refresh }
          },
        })
        return { id: 'home', view: () => view }
      },
    })
    places.router = router
    await settle()
    armed = true
    fake.tap()
    await settle()
    expect([router.current.id, ran]).toEqual(['other', []])
  })

  it('runs nothing when the app, asked for the rows of an action or whether it jumps, opens a screen and goes back', async () => {
    const places: { router?: Router } = {}
    const ran: string[] = []
    let at = ''
    const leave = () => {
      places.router?.open({ id: 'child', view: () => text({ body: 'Child' }) })
      places.router?.back()
    }
    const rows = action({
      id: 'rows',
      say: 'Rows',
      risk: 'safe',
      blocked: () => (at === 'rows' && leave(), null),
      run: () => void ran.push('rows'),
    })
    const jump = action({
      id: 'jump',
      say: 'Jump',
      risk: 'safe',
      blocked: () => (at === 'jump' && (at = 'jumping'), null),
      run: () => void ran.push('jump'),
    })
    const { fake, router } = world({
      home: () => ({
        id: 'home',
        view: () => text({ body: 'Home' }),
        actions: () => {
          if (at === 'jumping') {
            at = ''
            leave()
          }
          return [rows, jump]
        },
      }),
    })
    places.router = router
    await settle()
    at = 'rows'
    fake.pick('Rows')
    await settle()
    at = 'jump'
    fake.pick('Jump')
    await settle()
    expect(ran).toEqual([])
    at = ''
    fake.pick('Rows')
    fake.pick('Jump')
    await settle()
    expect(ran).toEqual(['rows', 'jump'])
  })

  it('runs nothing when the app, asked once more whether an action is blocked just before it runs, replaces the screen', async () => {
    const places: { router?: Router } = {}
    const ran: string[] = []
    let asked = 0
    const act = action({
      id: 'act',
      say: 'Act',
      risk: 'safe',
      blocked: () => {
        if (++asked === 2) places.router?.replace({ id: 'other', view: () => text({ body: 'Other' }) })
        return null
      },
      run: () => void ran.push('act'),
    })
    const { fake, router } = world({ home: () => ({ id: 'home', view: () => text({ body: 'Home' }), actions: () => [act] }) })
    places.router = router
    await settle()
    asked = 0
    fake.pick('Act')
    await settle()
    expect([asked, router.current.id, ran, fake.overlay()]).toEqual([2, 'other', [], ''])
  })

  it('runs nothing when the app, asked once more for the rows of an action just before it runs, replaces the screen', async () => {
    const places: { router?: Router } = {}
    const ran: string[] = []
    let asked = 0
    const pick = action({
      id: 'pick',
      say: 'Pick',
      risk: 'safe',
      targets: () => {
        if (++asked === 2) places.router?.replace({ id: 'other', view: () => text({ body: 'Other' }) })
        return [{ id: 'a', say: 'A', value: 'a' }]
      },
      run: row => void ran.push(row),
    })
    const { fake, router } = world({
      home: () => ({
        id: 'home',
        view: () => boxes([{ id: 'status', x: 0, y: 0, w: 576, h: 27, text: 'Ready' }], { on: { tap: { action: pick, target: 'a' } } }),
      }),
    })
    places.router = router
    await settle()
    asked = 0
    fake.tap()
    await settle()
    expect([asked, router.current.id, ran, fake.overlay()]).toEqual([2, 'other', [], ''])
  })

  it('runs what an app wrapped around an action, never the action under it', async () => {
    const ran: string[] = []
    const base = action({ id: 'act', say: 'Act', risk: 'safe', run: () => void ran.push('act') })
    const locked: Action = { ...base, run: async () => ({ done: false, why: 'blocked', say: 'Locked' }) }
    const { fake, front } = world({ home: () => ({ id: 'home', view: () => text({ body: 'Home' }), actions: () => [locked] }) })
    await settle()
    fake.pick('Act')
    await settle(100)
    expect([ran, front()]).toEqual([[], 'Locked'])
  })

  it('runs nothing when the app, asked for the value of the row that was meant, replaces the screen', async () => {
    const places: { router?: Router } = {}
    const ran: string[] = []
    let armed = false
    const row = {
      id: 'a',
      say: 'A',
      get value() {
        if (armed) places.router?.replace({ id: 'other', view: () => text({ body: 'Other' }) })
        armed = false
        return 'a'
      },
    }
    const pick = action({ id: 'pick', say: 'Pick', risk: 'safe', targets: () => [row], run: value => void ran.push(value) })
    const { fake, router } = world({
      home: () => ({
        id: 'home',
        view: () => boxes([{ id: 'status', x: 0, y: 0, w: 576, h: 27, text: 'Ready' }], { on: { tap: { action: pick, target: 'a' } } }),
      }),
    })
    places.router = router
    await settle()
    armed = true
    fake.tap()
    await settle()
    expect([router.current.id, ran]).toEqual(['other', []])
  })

  it("runs nothing when the app, asked for the work of an action, replaces the screen, and calls that work as the app's own", async () => {
    const places: { router?: Router } = {}
    const ran: string[] = []
    let armed = false
    const spec = {
      id: 'act',
      say: 'Act',
      risk: 'safe' as const,
      name: 'own',
      get run() {
        if (armed) places.router?.replace({ id: 'other', view: () => text({ body: 'Other' }) })
        armed = false
        return function (this: { name: string }) {
          ran.push(this.name)
        }
      },
    }
    const act = action(spec)
    const { fake, router } = world({ home: () => ({ id: 'home', view: () => text({ body: 'Home' }), actions: () => [act] }) })
    places.router = router
    await settle()
    fake.pick('Act')
    await settle()
    expect(ran).toEqual(['own'])
    armed = true
    fake.pick('Act')
    await settle()
    expect([router.current.id, ran]).toEqual(['other', ['own']])
  })

  it('draws nothing for a shell that the app ended as it was asked for a view', async () => {
    const life = new Lifetime()
    const mine = life.child()
    const fake = fakeBridge()
    let armed = false
    const router = new Router({
      home: {
        id: 'home',
        view: () => {
          if (armed) mine.end()
          return text({ body: armed ? 'After the end' : 'Home' })
        },
      },
    })
    const shell = new Shell(mine, new Glasses(life, fake.bridge), router)
    await settle()
    armed = true
    shell.redraw()
    await settle()
    expect(fake.lines()).toEqual(['Home'])
    life.end()
  })

  it("runs the work an app put in place of an action's own, on the very object the action was made as", async () => {
    const ran: string[] = []
    const act = action({ id: 'act', say: 'Act', risk: 'safe', run: () => void ran.push('first') })
    act.run = async () => (ran.push('put in its place'), { done: true })
    const { fake, router } = world({ home: () => ({ id: 'home', view: () => text({ body: 'Home' }), actions: () => [act] }) })
    await settle()
    fake.pick('Act')
    await settle()
    await router.run('act')
    expect(ran).toEqual(['put in its place', 'put in its place'])
  })

  it('runs nothing when an action an app made by hand, asked how much care it needs, opens another screen', async () => {
    const places: { router?: Router } = {}
    const ran: string[] = []
    let armed = false
    const own: Action = {
      id: 'own',
      say: 'Own',
      get risk() {
        if (armed) places.router?.open({ id: 'other', view: () => text({ body: 'Other' }) })
        armed = false
        return 'safe' as const
      },
      blocked: () => null,
      targets: () => null,
      run: async () => (ran.push('own'), { done: true }),
    }
    const { fake, router } = world({ home: () => ({ id: 'home', view: () => text({ body: 'Home' }), actions: () => [own] }) })
    places.router = router
    await settle()
    armed = true
    fake.pick('Own')
    await settle()
    expect([router.current.id, ran]).toEqual(['other', []])
  })

  it('runs nothing for a shell that the app ended as it was asked for the work of an action', async () => {
    const life = new Lifetime()
    const mine = life.child()
    const fake = fakeBridge()
    const ran: string[] = []
    const act = action({
      id: 'act',
      say: 'Act',
      risk: 'safe',
      get run() {
        mine.end()
        return () => void ran.push('act')
      },
    })
    new Shell(
      mine,
      new Glasses(life, fake.bridge),
      new Router({ home: { id: 'home', view: () => text({ body: 'Home' }), actions: () => [act] } }),
    )
    await settle()
    fake.pick('Act')
    await settle()
    expect(ran).toEqual([])
    life.end()
  })

  it.each(['at once', 'as whoever watches hears of the draw'])('takes back the frame it asked for when the app ends it %s', async when => {
    const life = new Lifetime()
    const mine = life.child()
    const fake = fakeBridge()
    let armed = false
    const glasses = new Glasses(life, fake.bridge, { watch: event => void (armed && event.at === 'ask' && mine.end()) })
    let body = 'Home'
    const shell = new Shell(mine, glasses, new Router({ home: { id: 'home', view: () => text({ body }) } }))
    await settle()
    body = 'After the end'
    armed = when !== 'at once'
    shell.redraw()
    mine.end()
    await settle()
    expect(fake.lines()).toEqual(['Home'])
    life.end()
  })

  it('asks an action an app made by hand for its work once at a tap, and runs the work it got then', async () => {
    const ran: number[] = []
    let asked = 0
    const own: Action = {
      id: 'own',
      say: 'Own',
      risk: 'safe',
      blocked: () => null,
      targets: () => null,
      get run() {
        const at = ++asked
        return async () => (ran.push(at), { done: true as const })
      },
    }
    const { fake } = world({ home: () => ({ id: 'home', view: () => text({ body: 'Home' }), actions: () => [own] }) })
    await settle()
    asked = 0
    fake.pick('Own')
    await settle()
    expect([asked, ran]).toEqual([1, [1]])
  })

  it('keeps the place of a text that follows its end, though the app let it not follow for one swipe', async () => {
    let end = true
    const body = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`).join('\n')
    const { fake, shell } = world({ home: () => ({ id: 'home', view: () => text({ title: 'Log', body, end }) }) })
    const last = () => fake.lines().at(-1)
    await settle()
    expect(last()).toBe('Line 30')
    fake.up()
    await settle()
    end = false
    shell.redraw()
    await settle()
    fake.up()
    await settle()
    const read = last()
    expect(read).not.toBe('Line 30')
    end = true
    shell.redraw()
    await settle()
    expect(last()).toBe(read)
  })

  it('asks an action for its work once at a tap, also one made by `action()` whose work the app then gave through a getter', async () => {
    const ran: number[] = []
    let asked = 0
    const act = action({ id: 'act', say: 'Act', risk: 'safe', run: () => {} })
    Object.defineProperty(act, 'run', {
      get: () => {
        const at = ++asked
        return async () => (ran.push(at), { done: true as const })
      },
    })
    const { fake } = world({ home: () => ({ id: 'home', view: () => text({ body: 'Home' }), actions: () => [act] }) })
    await settle()
    asked = 0
    fake.pick('Act')
    await settle()
    expect([asked, ran]).toEqual([1, [1]])
  })

  it('reads the work of an action before the value of the row it is for, as it always did', async () => {
    const order: string[] = []
    const act = action({
      id: 'act',
      say: 'Act',
      risk: 'safe',
      targets: () => [
        {
          id: 'a',
          say: 'A',
          get value() {
            order.push('value')
            return 'a'
          },
        },
      ],
      get run() {
        order.push('work')
        return () => {}
      },
    })
    await act.run('a')
    expect(order).toEqual(['work', 'value'])
  })

  it('leaves a card the app drew over a question of the shell when the router is closed', async () => {
    const ran: string[] = []
    const wipe = action({ id: 'wipe', say: 'Wipe', risk: 'confirm', run: () => void ran.push('wipe') })
    const { fake, front, glasses, router } = world({
      home: () => ({ id: 'home', view: () => text({ body: 'Home' }), actions: () => [wipe] }),
    })
    await settle()
    fake.pick('Wipe')
    await settle(100)
    expect(front()).toContain('Wipe?')
    glasses.overlay('Paused')
    await settle(100)
    router.close()
    await settle(100)
    fake.tap()
    await settle(100)
    expect([front(), ran]).toEqual(['Paused', []])
  })

  it('runs an action an app made by hand, as it always did', async () => {
    const ran: string[] = []
    const own: Action = {
      id: 'own',
      say: 'Own',
      risk: 'safe',
      blocked: () => null,
      targets: () => null,
      run: async () => (ran.push('own'), { done: true }),
    }
    const { fake } = world({ home: () => ({ id: 'home', view: () => text({ body: 'Home' }), actions: () => [own] }) })
    await settle()
    fake.pick('Own')
    await settle()
    expect(ran).toEqual(['own'])
  })

  it('keeps the row the cursor is on when a draw that was dropped had fewer rows', async () => {
    const places: { shell?: Shell } = {}
    const rows = ['One', 'Two', 'Three', 'Four', 'Five']
    let armed = false
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => {
        const few = armed
        if (armed) {
          armed = false
          places.shell?.redraw()
        }
        return (few ? rows.slice(0, 1) : rows).map(row => ({ id: row, say: row, value: row }))
      },
      run: () => {},
    })
    const { fake, shell, cursor } = world({ home: () => ({ id: 'home', view: () => list({ title: 'Rows', action: open }) }) })
    places.shell = shell
    await settle()
    for (let at = 0; at < 4; at++) fake.down()
    await settle()
    expect(cursor()).toBe('Five')
    armed = true
    shell.redraw()
    await settle()
    shell.redraw()
    await settle()
    expect(cursor()).toBe('Five')
  })

  it('keeps the place a text is read at when a draw that was dropped had a shorter text', async () => {
    const places: { shell?: Shell } = {}
    const long = Array.from({ length: 40 }, (_, at) => `Line ${at + 1}`).join('\n')
    let armed = false
    const view = () => {
      const page = text({ body: long })
      Object.defineProperty(page, 'body', {
        get: () => {
          if (!armed) return long
          armed = false
          places.shell?.redraw()
          return 'Short'
        },
      })
      return page
    }
    const { fake, shell } = world({ home: () => ({ id: 'home', view }) })
    places.shell = shell
    const top = () => fake.lines()[0]
    await settle()
    fake.down()
    await settle()
    fake.down()
    await settle()
    const before = top()
    expect(before).not.toBe('Line 1')
    armed = true
    shell.redraw()
    await settle()
    shell.redraw()
    await settle()
    expect(top()).toBe(before)
  })

  it('takes a swipe up on a text that follows its end, though the app has since changed the view it gave', async () => {
    const body = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`).join('\n')
    const first = text({ body, end: true })
    let given = 0
    const { fake } = world({ home: () => ({ id: 'home', view: () => (given++ === 0 ? first : text({ body, end: true })) }) })
    await settle()
    const tail = fake.lines()
    expect(tail.at(-1)).toBe('Line 30')
    ;(first as { end?: boolean }).end = false
    fake.up()
    await settle()
    expect(fake.lines().at(-1)).not.toBe('Line 30')
  })

  it('draws a screen with what a listener the app set on the router before the shell made ready for it', async () => {
    const life = new Lifetime()
    const fake = fakeBridge()
    const router = new Router({ home: { id: 'home', view: () => text({ body: 'Home' }) } })
    let label = 'Placeholder'
    router.onChange(current => void (current.id === 'timer' && (label = 'Timer ready')))
    new Shell(life, new Glasses(life, fake.bridge), router)
    await settle()
    router.open({ id: 'timer', view: () => text({ body: label }) })
    await settle()
    expect(fake.lines()).toEqual(['Timer ready'])
    life.end()
  })

  it('draws the list of the current screen, with the cursor on the first item', async () => {
    const { fake, cursor } = world()
    await settle()
    expect(fake.lines()).toEqual(['People', '> Ana', 'Ben', 'Cy'])
    expect(cursor()).toBe('Ana')
  })

  it('draws the next screen when the router moves, and the last one on the way back', async () => {
    const { fake, router } = world()
    await settle()
    router.open({ id: 'about', view: () => text({ title: 'About', body: 'Earshot' }) })
    await settle()
    expect(fake.lines()).toEqual(['About', 'Earshot'])
    router.back()
    await settle()
    expect(fake.lines()[0]).toBe('People')
  })

  it('draws again when asked, with what the app has now', async () => {
    const { fake, shell, people } = world()
    await settle()
    people.push('Di')
    shell.redraw()
    await settle()
    expect(fake.lines()).toContain('Di')
  })

  it('lists the actions of a screen that has no view of its own', async () => {
    const { fake, menu, ran } = world({ home: ({ refresh }) => ({ id: 'bare', actions: () => [refresh] }) })
    await settle()
    expect(fake.lines()).toEqual(['> Refresh', 'Go back', 'Go home'])
    expect(menu()).toEqual([])
    fake.tap()
    await settle()
    expect(ran).toEqual(['refresh'])
  })

  it('stops with its lifetime', async () => {
    const { fake, life, router } = world()
    await settle()
    life.end()
    router.open({ id: 'about', view: () => text({ body: 'Earshot' }) })
    fake.down()
    await settle()
    expect(fake.lines()[0]).toBe('People')
  })
})

describe('a text that stays at its end', () => {
  it('draws its newest line on the glasses also when the lines before it are long, and holds its place once swiped up', async () => {
    const { fake, router, shell } = world()
    const log = [...Array.from({ length: 12 }, () => 'i'.repeat(115)), 'LATEST']
    router.open({ id: 'log', view: () => text({ body: log.join('\n'), end: true }) })
    await settle()
    expect(fake.lines().at(-1)).toBe('LATEST')
    fake.up()
    await settle()
    expect(fake.lines()).not.toContain('LATEST')
    const held = fake.lines()
    log.push('NEWER')
    shell.redraw()
    await settle()
    expect(fake.lines()).toEqual(held)
  })
})

describe('a text that stays at its end, with pages the byte limit keeps short', () => {
  it('shows every line to a wearer who swipes up to the top and back down', async () => {
    const { fake, router } = world()
    const dense = Array.from({ length: 12 }, (_, at) => `${String(at).padStart(2, '0')}${'í'.repeat(110)}`)
    router.open({ id: 'log', view: () => text({ title: 'Log', body: dense.join('\n'), end: true }) })
    await settle()
    const seen = new Set<string>()
    const look = () => fake.lines().forEach(line => /^\d\d/.test(line) && seen.add(line.slice(0, 2)))
    look()
    for (let swipes = 0; swipes < 12; swipes++) {
      fake.up()
      await settle()
      look()
    }
    expect([...seen].sort()).toEqual(dense.map(line => line.slice(0, 2)))
    for (let swipes = 0; swipes < 12; swipes++) {
      fake.down()
      await settle()
    }
    expect(fake.lines().at(-1)?.slice(0, 2)).toBe('11')
  })
})

describe('a text that stays at its end, with a page that holds one line', () => {
  it('moves one line at a swipe, so the wearer reads each of them, up and down', async () => {
    const { fake, router } = world()
    const heavy = Array.from({ length: 5 }, (_, at) => `${'🧪'.repeat(130)}${at}`)
    router.open({ id: 'log', view: () => text({ body: heavy.join('\n'), end: true }) })
    await settle()
    const shown = () =>
      fake
        .lines()
        .map(line => line.at(-1))
        .join('')
    const read = [shown()]
    for (let swipes = 0; swipes < 4; swipes++) {
      fake.up()
      await settle()
      read.push(shown())
    }
    for (let swipes = 0; swipes < 4; swipes++) {
      fake.down()
      await settle()
      read.push(shown())
    }
    expect(read).toEqual(['4', '3', '2', '1', '0', '1', '2', '3', '4'])
  })
})

describe('a text that stays at its end, while more of it is on its way to the glasses', () => {
  it('counts a swipe from the page the wearer is looking at, not from one not yet drawn', async () => {
    const { fake, router, shell } = world()
    const log = Array.from({ length: 12 }, (_, at) => `Line ${at + 1}`)
    router.open({ id: 'log', view: () => text({ title: 'Log', body: log.join('\n'), end: true }) })
    await settle()
    expect(fake.lines().at(-1)).toBe('Line 12')
    let release = () => {}
    const waiting = new Promise<void>(go => (release = go))
    const real = fake.bridge.textContainerUpgrade
    fake.bridge.textContainerUpgrade = async upgrade => {
      await waiting
      return real(upgrade)
    }
    for (let at = 13; at <= 24; at++) log.push(`Line ${at}`)
    shell.redraw()
    await settle(0)
    fake.up()
    release()
    await settle()
    expect(fake.lines()[1]).toBe('Line 2')
  })
})

const held = (fake: ReturnType<typeof world>['fake']) => {
  let release = () => {}
  const waiting = new Promise<void>(go => (release = go))
  const real = fake.bridge.textContainerUpgrade
  fake.bridge.textContainerUpgrade = async upgrade => {
    await waiting
    return real(upgrade)
  }
  return () => release()
}

function random(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

describe('a text that stays at its end, swiped any way while the glasses are behind and more text comes', () => {
  type Step = 'up' | 'down' | 'elsewhere' | 'drawn' | { more: string[] } | { keep: number }
  const SEEDS = Array.from({ length: 300 }, (_, seed) => seed + 1)
  const isSwipe = (step: Step) => step === 'up' || step === 'down'

  function steps(seed: number): Step[] {
    const next = random(seed)
    let line = 30
    return Array.from({ length: 1 + Math.floor(next() * 9) }, (): Step => {
      const pick = next()
      if (pick < 0.3) return 'up'
      if (pick < 0.6) return 'down'
      if (pick < 0.68) return 'elsewhere'
      if (pick < 0.78) return 'drawn'
      if (pick < 0.84) return { keep: 1 + Math.floor(next() * 40) }
      return {
        more: Array.from({ length: 1 + Math.floor(next() * 12) }, () => `Line ${++line}${next() < 0.2 ? ' ' + 'í'.repeat(110) : ''}`),
      }
    })
  }

  function swipesFirst(taken: Step[]): Step[] {
    const windows: Step[][] = [[]]
    for (const step of taken) step === 'drawn' ? windows.push([]) : windows.at(-1)?.push(step)
    return windows.flatMap(window => [...window.filter(isSwipe), ...window.filter(step => !isSwipe(step))])
  }

  async function shownAfter(taken: Step[], behind: boolean): Promise<string[]> {
    const { fake, router, shell } = world()
    const log = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`)
    router.open({ id: 'log', view: () => text({ title: `${log.length} lines`, body: log.join('\n'), end: true }) })
    await settle()
    let release = behind ? held(fake) : () => {}
    for (const step of taken) {
      if (step === 'up' || step === 'down') fake[step]()
      else if (step === 'elsewhere') {
        router.open({ id: 'about', view: () => text({ body: 'Earshot' }) })
        router.back()
      } else if (step === 'drawn') {
        release()
        await settle()
        release = behind ? held(fake) : () => {}
      } else {
        if ('keep' in step) log.length = Math.min(log.length, step.keep)
        else log.push(...step.more)
        shell.redraw()
      }
      await settle(behind ? 0 : undefined)
    }
    release()
    await settle()
    return fake.lines()
  }

  it.each(SEEDS)(
    'lands where the same swipes land when each is drawn before the next, with what else happened meanwhile after them (seed %i)',
    async seed => {
      const taken = steps(seed)
      expect(await shownAfter(taken, true)).toEqual(await shownAfter(swipesFirst(taken), false))
    },
  )
})

describe('a text that stays at its end, swiped twice before the glasses have drawn the first swipe', () => {
  it('counts the second swipe on from the first, so neither is lost', async () => {
    const { fake, router } = world()
    const log = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`)
    router.open({ id: 'log', view: () => text({ title: 'Log', body: log.join('\n'), end: true }) })
    await settle()
    expect(fake.lines()[1]).toBe('Line 22')
    const release = held(fake)
    fake.up()
    fake.up()
    release()
    await settle()
    expect(fake.lines()[1]).toBe('Line 18')
  })

  it('counts a swipe back the other way on from the swipes before it, also when those reached the end', async () => {
    const { fake, router } = world()
    const log = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`)
    router.open({ id: 'log', view: () => text({ title: 'Log', body: log.join('\n'), end: true }) })
    await settle()
    fake.up()
    await settle()
    fake.up()
    await settle()
    expect(fake.lines()[1]).toBe('Line 18')
    const release = held(fake)
    fake.down()
    fake.down()
    fake.up()
    release()
    await settle()
    expect(fake.lines()[1]).toBe('Line 20')
  })

  it('goes on following the end after swipes that came back to it before the glasses had drawn any of them', async () => {
    const { fake, router, shell } = world()
    const log = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`)
    router.open({ id: 'log', view: () => text({ title: 'Log', body: log.join('\n'), end: true }) })
    await settle()
    const release = held(fake)
    fake.up()
    fake.down()
    release()
    await settle()
    log.push('Line 31')
    shell.redraw()
    await settle()
    expect(fake.lines().at(-1)).toBe('Line 31')
  })

  it('counts a swipe on from the swipes before it, not from text the app added between them that no one has seen', async () => {
    const { fake, router, shell } = world()
    const log = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`)
    router.open({ id: 'log', view: () => text({ title: 'Log', body: log.join('\n'), end: true }) })
    await settle()
    expect(fake.lines()[1]).toBe('Line 22')
    const release = held(fake)
    fake.up()
    fake.down()
    for (let at = 31; at <= 50; at++) log.push(`Line ${at}`)
    shell.redraw()
    fake.up()
    release()
    await settle()
    expect(fake.lines()[1]).toBe('Line 20')
  })

  it('keeps a swipe that is not yet drawn when another screen was opened and left before the glasses drew anything', async () => {
    const { fake, router } = world()
    const log = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`)
    router.open({ id: 'log', view: () => text({ title: 'Log', body: log.join('\n'), end: true }) })
    await settle()
    expect(fake.lines()[1]).toBe('Line 22')
    const release = held(fake)
    fake.up()
    router.open({ id: 'about', view: () => text({ body: 'Earshot' }) })
    router.back()
    fake.up()
    release()
    await settle()
    expect(fake.lines()[1]).toBe('Line 18')
  })

  it('counts a swipe up from the page the wearer saw, when a swipe down at the end only went on following it', async () => {
    const { fake, router, shell } = world()
    const log = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`)
    router.open({ id: 'log', view: () => text({ title: 'Log', body: log.join('\n'), end: true }) })
    await settle()
    expect(fake.lines()[1]).toBe('Line 22')
    const release = held(fake)
    for (let at = 31; at <= 50; at++) log.push(`Line ${at}`)
    shell.redraw()
    fake.down()
    fake.up()
    release()
    await settle()
    expect(fake.lines()[1]).toBe('Line 20')
  })

  it('counts a swipe from the text the wearer saw also when the app changes that very view and hands it over again', async () => {
    const { fake, router, shell } = world()
    const view = text({ title: 'Log', body: Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`).join('\n'), end: true })
    router.open({ id: 'log', view: () => view })
    await settle()
    expect(fake.lines()[1]).toBe('Line 22')
    const release = held(fake)
    if (view.kind === 'text') view.body = Array.from({ length: 50 }, (_, at) => `Line ${at + 1}`).join('\n')
    shell.redraw()
    fake.up()
    release()
    await settle()
    expect(fake.lines()[1]).toBe('Line 20')
  })

  it('counts a swipe from the frame the glasses have just shown, when a newer one was already waiting behind it', async () => {
    const { fake, router, shell } = world()
    const log = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`)
    router.open({ id: 'log', view: () => text({ title: 'Log', body: log.join('\n'), end: true }) })
    await settle()
    const first = held(fake)
    for (let at = 31; at <= 40; at++) log.push(`Line ${at}`)
    shell.redraw()
    await settle(0)
    for (let at = 41; at <= 50; at++) log.push(`Line ${at}`)
    shell.redraw()
    first()
    const second = held(fake)
    await settle(0)
    expect(fake.lines().at(-1)).toBe('Line 40')
    fake.up()
    second()
    await settle()
    expect(fake.lines()[1]).toBe('Line 30')
  })

  it.each(['begin', 'end'] as const)(
    'counts a swipe from the frame the glasses show, also when the app drew again as it was told of the %s of that frame',
    async moment => {
      const log = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`)
      let again = false
      let hold = false
      const watch = (event: Drawing) => {
        if (again && event.at === moment) {
          again = false
          hold = true
          for (let at = 41; at <= 50; at++) log.push(`Line ${at}`)
          shell.redraw()
        }
        if (hold && event.at === 'end') {
          hold = false
          release = held(fake)
        }
      }
      const { fake, router, shell } = world({ watch })
      let release = () => {}
      router.open({ id: 'log', view: () => text({ title: 'Log', body: log.join('\n'), end: true }) })
      await settle()
      for (let at = 31; at <= 40; at++) log.push(`Line ${at}`)
      again = true
      shell.redraw()
      await settle(0)
      expect(fake.lines().at(-1)).toBe('Line 40')
      fake.up()
      release()
      await settle()
      expect(fake.lines()[1]).toBe('Line 30')
    },
  )

  it('counts a swipe from text the glasses wrote in place while a rebuild of the page was held back', async () => {
    const log = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`)
    const { fake, glasses, router, shell } = world()
    const offered = [action({ id: 'mark', say: 'Mark', risk: 'safe', run: () => {} })]
    router.open({ id: 'log', actions: () => offered, view: () => text({ title: 'Log', body: log.join('\n'), end: true }) })
    await settle()
    let done = () => {}
    glasses.holdRebuilds(new Promise<void>(go => (done = go)))
    for (let at = 31; at <= 40; at++) log.push(`Line ${at}`)
    offered[0] = action({ id: 'clear', say: 'Clear', risk: 'safe', run: () => {} })
    shell.redraw()
    await settle()
    expect(fake.lines().at(-1)).toBe('Line 40')
    fake.up()
    done()
    await settle()
    expect(fake.lines()[1]).toBe('Line 30')
  })

  it('lays the texts that came in the meantime out in the order they were asked for, also when one was asked for from inside the telling of another', async () => {
    let lines = 30
    let end = true
    let again = false
    const places: { shell?: Shell } = {}
    const watch = (event: Drawing) => {
      if (!again || event.at !== 'ask') return
      again = false
      lines = 24
      end = true
      places.shell?.redraw()
    }
    const { fake, router, shell } = world({ watch })
    places.shell = shell
    router.open({
      id: 'log',
      view: () => text({ title: 'Log', body: Array.from({ length: lines }, (_, at) => `Line ${at + 1}`).join('\n'), end }),
    })
    await settle()
    expect(fake.lines().at(-1)).toBe('Line 30')
    const release = held(fake)
    lines = 15
    end = false
    again = true
    shell.redraw()
    fake.up()
    release()
    await settle()
    const nested = fake.lines()

    lines = 30
    end = true
    router.back()
    router.open({
      id: 'log',
      view: () => text({ title: 'Log', body: Array.from({ length: lines }, (_, at) => `Line ${at + 1}`).join('\n'), end }),
    })
    await settle()
    fake.up()
    await settle()
    lines = 15
    end = false
    shell.redraw()
    await settle()
    lines = 24
    end = true
    shell.redraw()
    await settle()
    expect(nested).toEqual(fake.lines())
  })

  it('takes swipes on a frame though the shell was asked something else while that frame was being asked for', async () => {
    let poke = false
    const places: { fake?: ReturnType<typeof fakeBridge> } = {}
    const watch = (event: Drawing) => {
      if (!poke || event.at !== 'ask') return
      poke = false
      places.fake?.menu(999)
    }
    const { fake, router, shell } = world({ watch })
    places.fake = fake
    router.open({ id: 'log', view: () => text({ title: 'Log', body: Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`).join('\n') }) })
    await settle()
    poke = true
    shell.redraw()
    await settle(4_000)
    expect(fake.lines()[1]).toBe('Line 1')
    fake.down()
    await settle()
    expect(fake.lines()[1]).toBe('Line 3')
  })

  it('takes swipes on the screen an app opened from inside the telling of a draw of the screen before', async () => {
    let jump = false
    const watch = (event: Drawing) => {
      if (!jump || event.at !== 'ask') return
      jump = false
      router.open({
        id: 'log',
        view: () => text({ title: 'Log', body: Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`).join('\n') }),
      })
    }
    const { fake, router, shell } = world({ watch })
    await settle()
    jump = true
    shell.redraw()
    await settle()
    expect(fake.lines()[1]).toBe('Line 1')
    fake.down()
    await settle()
    expect(fake.lines()[1]).toBe('Line 3')
  })

  it('counts a swipe from text written in place during a held rebuild, also when the app drew again as it was told the frame waits', async () => {
    const log = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`)
    let again = false
    let release = () => {}
    const watch = (event: Drawing) => {
      if (!again || event.at !== 'wait') return
      again = false
      for (let at = 41; at <= 50; at++) log.push(`Line ${at}`)
      shell.redraw()
    }
    const { fake, glasses, router, shell } = world({ watch })
    const offered = [action({ id: 'mark', say: 'Mark', risk: 'safe', run: () => {} })]
    router.open({ id: 'log', actions: () => offered, view: () => text({ title: 'Log', body: log.join('\n'), end: true }) })
    await settle()
    let done = () => {}
    glasses.holdRebuilds(new Promise<void>(go => (done = go)))
    for (let at = 31; at <= 40; at++) log.push(`Line ${at}`)
    offered[0] = action({ id: 'clear', say: 'Clear', risk: 'safe', run: () => {} })
    again = true
    const real = fake.bridge.textContainerUpgrade
    let writes = 0
    fake.bridge.textContainerUpgrade = async upgrade => {
      if (++writes > 1) await new Promise<void>(go => (release = go))
      return real(upgrade)
    }
    shell.redraw()
    await settle(0)
    expect(fake.lines().at(-1)).toBe('Line 40')
    fake.up()
    release()
    done()
    await settle()
    expect(fake.lines()[1]).toBe('Line 30')
  })

  it('counts a swipe from the words the glasses took, also when they refused the title that came with them', async () => {
    const { fake, router, shell } = world()
    const log = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`)
    let title = 'Log'
    router.open({ id: 'log', view: () => text({ title, body: log.join('\n'), end: true }) })
    await settle()
    title = 'Log, later'
    for (let at = 31; at <= 40; at++) log.push(`Line ${at}`)
    fake.refuse('update', 1)
    shell.redraw()
    await settle(0)
    expect(fake.lines().at(-1)).toBe('Line 40')
    fake.up()
    await settle(5_000)
    expect(fake.lines()[1]).toBe('Line 30')
  })

  it('counts a swipe that comes while the glasses are being asked for the one before it on from that one', async () => {
    let more = false
    const watch = (event: Drawing) => {
      if (!more || event.at !== 'ask') return
      more = false
      fake.up()
    }
    const { fake, router } = world({ watch })
    const log = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`)
    router.open({ id: 'log', view: () => text({ title: 'Log', body: log.join('\n'), end: true }) })
    await settle()
    expect(fake.lines()[1]).toBe('Line 22')
    more = true
    fake.up()
    await settle()
    expect(fake.lines()[1]).toBe('Line 18')
  })

  it('counts a swipe from words the glasses have just taken, when it comes as whoever watches is told of that answer', async () => {
    let swipe = false
    const watch = (event: Drawing) => {
      if (!swipe || event.at !== 'answer' || !event.ok || event.box !== 'body') return
      swipe = false
      fake.up()
    }
    const { fake, router, shell } = world({ watch })
    const log = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`)
    router.open({ id: 'log', view: () => text({ title: 'Log', body: log.join('\n'), end: true }) })
    await settle()
    for (let at = 31; at <= 40; at++) log.push(`Line ${at}`)
    swipe = true
    shell.redraw()
    await settle()
    expect(fake.lines()[1]).toBe('Line 30')
  })

  it('runs a pick from the menu the glasses show, though a picture of that page is still refused', async () => {
    const ran: string[] = []
    const { fake, router } = world()
    await settle()
    const go = action({ id: 'go', say: 'Go', risk: 'safe', run: () => void ran.push('go') })
    fake.refuse('picture', 100)
    router.open({
      id: 'card',
      actions: () => [go],
      view: () =>
        boxes([{ id: 'title', x: 0, y: 0, w: 200, h: 40, text: 'Card' }], {
          pictures: [{ id: 'icon', x: 376, y: 54, w: 200, h: 100, key: 'v1', data: new Uint8Array([1, 2, 3]) }],
        }),
    })
    await settle()
    fake.pick('Go')
    await settle(100)
    expect(ran).toEqual(['go'])
  })

  it('follows its end from the moment an app turns that on, also on a screen that was swiped before', async () => {
    const { fake, router, shell } = world()
    const log = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`)
    let end = false
    router.open({ id: 'log', view: () => text({ title: 'Log', body: log.join('\n'), end }) })
    await settle()
    fake.down()
    await settle()
    fake.up()
    await settle()
    expect(fake.lines()[1]).toBe('Line 1')
    end = true
    shell.redraw()
    await settle()
    expect(fake.lines()[1]).toBe('Line 22')
    log.push('Line 31')
    shell.redraw()
    await settle()
    expect(fake.lines().at(-1)).toBe('Line 31')
  })

  it('drops a swipe not yet drawn when its screen is replaced, also by a new showing of the very same screen', async () => {
    const { fake, router, shell } = world()
    let lines = 30
    const body = () => Array.from({ length: lines }, (_, at) => `Line ${at + 1}`).join('\n')
    const log = { id: 'log', view: () => text({ title: 'Log', body: body(), end: true }) }
    router.open(log)
    await settle()
    const release = held(fake)
    fake.up()
    lines = 3
    router.replace(log)
    lines = 50
    shell.redraw()
    fake.up()
    release()
    await settle()
    expect(fake.lines()[1]).toBe('Line 42')
  })

  it('keeps the swipes and the words of a screen that stays on the path while the very same screen is opened over it and left', async () => {
    const { fake, router, shell } = world()
    const lines = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`)
    const log = { id: 'log', view: () => text({ title: 'Log', body: lines.join('\n'), end: true }) }
    router.open(log)
    await settle()
    const release = held(fake)
    fake.up()
    fake.down()
    router.open(log)
    router.back()
    for (let at = 31; at <= 50; at++) lines.push(`Line ${at}`)
    shell.redraw()
    fake.up()
    release()
    await settle()
    expect(fake.lines()[1]).toBe('Line 20')
  })

  it('keeps a swipe not yet drawn on a screen lower on the path while screens above it come and go', async () => {
    const { fake, router } = world()
    const log = {
      id: 'log',
      view: () => text({ title: 'Log', body: Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`).join('\n'), end: true }),
    }
    router.open(log)
    await settle()
    const release = held(fake)
    fake.up()
    router.open({ id: 'about', view: () => text({ body: 'Earshot' }) })
    router.replace({ id: 'more', view: () => text({ body: 'More' }) })
    router.back()
    fake.up()
    release()
    await settle()
    expect(fake.lines()[1]).toBe('Line 18')
  })

  it('takes no swipe for a screen while the glasses still show the one that was opened over it and left', async () => {
    const { fake, router } = world()
    const lines = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`)
    router.open({ id: 'log', view: () => text({ title: 'Log', body: lines.join('\n'), end: true }) })
    await settle()
    const first = held(fake)
    fake.up()
    fake.down()
    router.open({ id: 'about', view: () => text({ body: 'Earshot' }) })
    first()
    await settle()
    expect(fake.lines()).toEqual(['Earshot'])
    const second = held(fake)
    for (let at = 31; at <= 50; at++) lines.push(`Line ${at}`)
    router.back()
    fake.up()
    second()
    await settle()
    expect(fake.lines()[1]).toBe('Line 42')
  })

  it('gives each showing of a screen a place of its own, so a swipe on one opened over itself leaves the one below where it was', async () => {
    const { fake, router } = world()
    const log = {
      id: 'log',
      view: () => text({ title: 'Log', body: Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`).join('\n'), end: true }),
    }
    router.open(log)
    await settle()
    router.open(log)
    await settle()
    fake.up()
    router.back()
    await settle()
    expect(fake.lines()[1]).toBe('Line 22')
  })

  it('keeps a swipe not yet drawn on a screen while a shorter showing of that very screen comes and goes over it', async () => {
    const { fake, router } = world()
    let lines = 30
    const log = {
      id: 'log',
      view: () => text({ title: 'Log', body: Array.from({ length: lines }, (_, at) => `Line ${at + 1}`).join('\n'), end: true }),
    }
    router.open(log)
    await settle()
    const release = held(fake)
    fake.up()
    lines = 3
    router.open(log)
    lines = 30
    router.back()
    release()
    await settle()
    expect(fake.lines()[1]).toBe('Line 20')
  })

  it('lets an app replace its home screen with a shell attached, and draws the new one', async () => {
    const { fake, router } = world()
    await settle()
    router.replace({ id: 'next', view: () => text({ body: 'Next home' }) })
    await settle()
    expect(fake.lines()).toEqual(['Next home'])
  })

  it('sends the glasses no frame asked for just before the router was closed, nor with an overlay after', async () => {
    const { fake, router, shell } = world()
    let body = 'Before'
    router.open({ id: 'note', view: () => text({ body }) })
    await settle()
    body = 'Never to be shown'
    shell.redraw()
    router.close()
    await settle()
    shell.notice('Status')
    await settle(5_000)
    expect(fake.lines()).toEqual(['Before'])
  })

  it('E15: runs no control while a picture beside it is refused, and runs it once the glasses show the whole frame', async () => {
    const ran: string[] = []
    const { fake, router } = world()
    const pause = action({ id: 'pause', say: 'Pause', risk: 'safe', run: () => void ran.push('pause') })
    fake.refuse('picture', 3)
    router.open({
      id: 'player',
      view: () =>
        boxes([{ id: 'prompt', x: 0, y: 0, w: 200, h: 40, text: 'Tap to pause' }], {
          on: { tap: pause },
          pictures: [{ id: 'cover', x: 376, y: 54, w: 200, h: 100, key: 'v1', data: new Uint8Array([1, 2, 3]) }],
        }),
    })
    await settle()
    expect(fake.lines()).toEqual(['Tap to pause'])
    fake.tap()
    await settle(100)
    const early = [...ran]
    await settle(60_000)
    fake.tap()
    await settle(100)
    expect([early, ran]).toEqual([[], ['pause']])
  })

  it('sends the glasses none of several frames asked for before the router was closed, nor with an overlay after', async () => {
    const { fake, router, shell } = world()
    let body = 'Before'
    router.open({ id: 'note', view: () => text({ body }) })
    await settle()
    body = 'Stale'
    shell.redraw()
    body = 'Newest'
    shell.redraw()
    router.close()
    await settle()
    shell.notice('Status')
    await settle(5_000)
    expect(fake.lines()).toEqual(['Before'])
  })

  it('takes no swipe on a text before any of its words are on the glasses', async () => {
    const fake = fakeBridge()
    const life = new Lifetime()
    const glasses = new Glasses(life, fake.bridge)
    let created = () => {}
    const creating = new Promise<void>(go => (created = go))
    const real = fake.bridge.createStartUpPageContainer
    fake.bridge.createStartUpPageContainer = async page => (await creating, real(page))
    const body = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`).join('\n')
    new Shell(life, glasses, new Router({ home: { id: 'log', view: () => text({ title: 'Log', body }) } }))
    fake.down()
    created()
    await settle()
    expect(fake.lines()[1]).toBe('Line 1')
    life.end()
  })

  it('leaves a frame the app drew on the glasses itself when the router is closed, and takes back only its own', async () => {
    const { fake, glasses, router, shell } = world()
    let body = 'Before'
    router.open({ id: 'note', view: () => text({ body }) })
    await settle()
    body = 'Never to be shown'
    shell.redraw()
    glasses.draw({ boxes: [{ id: 'count', x: 0, y: 0, w: 200, h: 40, text: 'Countdown' }] })
    router.close()
    await settle()
    expect(fake.lines()).toEqual(['Countdown'])
  })

  it('sends the glasses no blank page when the router is closed before anything was shown', async () => {
    const fake = fakeBridge()
    const life = new Lifetime()
    const router = new Router({ home: { id: 'home', view: () => text({ body: 'Home' }) } })
    new Shell(life, new Glasses(life, fake.bridge), router)
    router.close()
    await settle()
    expect(fake.calls).toEqual([])
    life.end()
  })

  it('takes back its frames when the router is closed, also when what a turn left behind throws as it is called off', async () => {
    const { fake, life, router, shell } = world({
      voice: {
        transcribe: (_audio, turn) => {
          turn?.own(() => {
            throw new Error('cleanup failed')
          })
          return new Promise<string>(() => {})
        },
      },
    })
    let body = 'Before'
    router.open({ id: 'note', view: () => text({ body }) })
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(400))
    fake.sound(tone(400))
    fake.release()
    await settle(50)
    body = 'Never to be shown'
    shell.redraw()
    const reported = vi.fn()
    vi.stubGlobal('reportError', reported)
    expect(() => router.close()).not.toThrow()
    expect(reported.mock.calls.map(([error]) => String(error))).toEqual([TURN_END])
    await settle()
    expect(fake.lines().join(' ')).not.toContain('Never to be shown')
    life.end()
  })

  it('lets an app replace its home screen also when that screen redraws as it leaves', async () => {
    const fake = fakeBridge()
    const life = new Lifetime()
    const glasses = new Glasses(life, fake.bridge)
    const made: { shell?: Shell } = {}
    const router = new Router({
      home: { id: 'home', enter: left => void left.own(() => made.shell?.redraw()), view: () => text({ body: 'Home' }) },
    })
    made.shell = new Shell(life, glasses, router)
    await settle()
    router.replace({ id: 'next', view: () => text({ body: 'Next home' }) })
    await settle()
    expect(fake.lines()).toEqual(['Next home'])
    life.end()
  })

  it('takes no swipe on its text while the glasses show a frame the app drew on them itself, in place of its first', async () => {
    const fake = fakeBridge()
    const life = new Lifetime()
    const glasses = new Glasses(life, fake.bridge)
    const body = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`).join('\n')
    new Shell(life, glasses, new Router({ home: { id: 'log', view: () => text({ title: 'Log', body }) } }))
    glasses.draw({ boxes: [{ id: 'count', x: 0, y: 0, w: 200, h: 40, text: 'Countdown' }] })
    await settle()
    expect(fake.lines()).toEqual(['Countdown'])
    fake.down()
    await settle()
    expect(fake.lines()).toEqual(['Countdown'])
    life.end()
  })

  it('sends the glasses no empty page when the router is closed by the first screen as it is asked for its view', async () => {
    const fake = fakeBridge()
    const life = new Lifetime()
    let closed = false
    const router: Router = new Router({
      home: {
        id: 'home',
        view: () => {
          if (!closed) {
            closed = true
            router.close()
          }
          return text({ body: 'Home' })
        },
      },
    })
    new Shell(life, new Glasses(life, fake.bridge), router)
    await settle()
    expect(fake.calls).toEqual([])
    life.end()
  })

  it('opens no list of rows for an action whose screen was replaced as the app was asked for those rows', async () => {
    const { fake, router } = world()
    let moved = false
    const rows = action({
      id: 'rows',
      say: 'Rows',
      risk: 'safe',
      targets: () => {
        if (!moved) {
          moved = true
          router.replace({ id: 'other', view: () => text({ body: 'Other' }) })
        }
        return [{ id: 'a', say: 'Row', value: 'a' }]
      },
      run: () => {},
    })
    router.open({ id: 'card', actions: () => [rows], view: () => text({ body: 'Card' }) })
    await settle()
    moved = false
    fake.pick('Rows')
    await settle()
    expect(router.current.id).toBe('other')
  })

  it('sends the glasses no frame that a draw asked for from inside another, when the router is closed right after', async () => {
    let nest = false
    let body = 'Before'
    const watch = (event: Drawing) => {
      if (!nest || event.at !== 'ask') return
      nest = false
      body = 'Nested'
      shell.redraw()
    }
    const { fake, router, shell } = world({ watch })
    router.open({ id: 'note', view: () => text({ body }) })
    await settle()
    body = 'Outer'
    nest = true
    shell.redraw()
    router.close()
    await settle()
    expect(fake.lines()).toEqual(['Before'])
  })

  it('keeps a notice a home screen gives as it is replaced, for as long as any notice stays', async () => {
    const fake = fakeBridge()
    const life = new Lifetime()
    const made: { shell?: Shell } = {}
    const router = new Router({
      home: { id: 'home', enter: left => void left.own(() => made.shell?.notice('Saved')), view: () => text({ body: 'Home' }) },
    })
    made.shell = new Shell(life, new Glasses(life, fake.bridge), router)
    await settle()
    router.replace({ id: 'next', view: () => text({ body: 'Next home' }) })
    await settle()
    expect(fake.overlay()).toBe('Saved')
    life.end()
  })

  it('counts a swipe from the very words it drew, also when the app gives them through a getter that later says more', async () => {
    const { fake, router } = world()
    let reads = 0
    const view = {
      kind: 'text' as const,
      end: true,
      get body() {
        return Array.from({ length: reads++ ? 40 : 30 }, (_, at) => `Line ${at + 1}`).join('\n')
      },
    }
    router.open({ id: 'log', view: () => view })
    await settle()
    const first = fake.lines()[0]
    fake.up()
    await settle()
    expect([first, fake.lines()[0]]).toEqual(['Line 21', 'Line 19'])
  })

  it('runs nothing for a tap or a swipe once the router is closed', async () => {
    const ran: string[] = []
    const { fake, router } = world()
    const count = action({ id: 'count', say: 'Count', risk: 'safe', run: () => void ran.push('count') })
    router.open({
      id: 'card',
      view: () => boxes([{ id: 'title', x: 0, y: 0, w: 200, h: 40, text: 'Card' }], { on: { tap: count, up: count } }),
    })
    await settle()
    router.close()
    fake.tap()
    fake.up()
    await settle()
    expect(ran).toEqual([])
  })

  it('sends the glasses no frame of a showing that was closed while that frame was being asked for', async () => {
    let close = false
    const watch = (event: Drawing) => {
      if (!close || event.at !== 'ask') return
      close = false
      router.close()
    }
    const { fake, router, shell } = world({ watch })
    let body = 'Before'
    router.open({ id: 'note', view: () => text({ body }) })
    await settle()
    body = 'Never to be shown'
    close = true
    shell.redraw()
    await settle()
    expect(fake.lines()).toEqual(['Before'])
  })

  it('draws the screen a list moved on to while it was asked for its rows, not the list it left', async () => {
    const { fake, router } = world()
    const index = { id: 'index', view: () => text({ body: 'Index' }) }
    let moved = false
    const pick = action({
      id: 'pick',
      say: 'Pick',
      risk: 'safe',
      targets: () => {
        if (!moved) {
          moved = true
          router.replace(index)
        }
        return [{ id: 'a', say: 'Row', value: 'a' }]
      },
      run: () => {},
    })
    router.open({ id: 'rows', view: () => list({ title: 'Rows', action: pick }) })
    await settle()
    expect(fake.lines()).toEqual(['Index'])
  })

  it('runs a pick for the screen whose words the glasses show under a menu that did not change, though its picture is still refused', async () => {
    const ran: string[] = []
    const { fake, router } = world()
    const refresh = action({ id: 'refresh', say: 'Refresh', risk: 'safe', run: () => void ran.push(router.current.id) })
    const card = (id: string) => ({
      id,
      actions: () => [refresh],
      view: () =>
        boxes([{ id: 'title', x: 0, y: 0, w: 200, h: 40, text: id }], {
          pictures: [{ id: 'icon', x: 376, y: 54, w: 200, h: 100, key: id, data: new Uint8Array([1, 2, 3]) }],
        }),
    })
    router.open(card('one'))
    await settle()
    fake.refuse('picture', 100)
    router.replace(card('two'))
    await settle()
    expect(fake.lines()).toEqual(['two'])
    fake.pick('Refresh')
    await settle(100)
    expect(ran).toEqual(['two'])
  })

  it('does not bring back, with an overlay, a frame that was taken back because its showing had closed', async () => {
    let close = false
    const watch = (event: Drawing) => {
      if (!close || event.at !== 'ask') return
      close = false
      router.close()
    }
    const { fake, router, shell } = world({ watch })
    let body = 'Before'
    router.open({ id: 'note', view: () => text({ body }) })
    await settle()
    body = 'Never to be shown'
    close = true
    shell.redraw()
    await settle()
    shell.notice('Status')
    await settle(5_000)
    expect(fake.lines()).toEqual(['Before'])
  })

  it('runs a pick for the newer screen from the moment its last changed words are taken, under a menu that did not change', async () => {
    const ran: string[] = []
    let pick = false
    const watch = (event: Drawing) => {
      if (!pick || event.at !== 'answer' || event.op !== 'update' || !event.ok) return
      pick = false
      fake.pick('Refresh')
    }
    const { fake, router } = world({ watch })
    const refresh = action({ id: 'refresh', say: 'Refresh', risk: 'safe', run: () => void ran.push(router.current.id) })
    const card = (id: string) => ({
      id,
      actions: () => [refresh],
      view: () => boxes([{ id: 'title', x: 0, y: 0, w: 200, h: 40, text: id }]),
    })
    router.open(card('one'))
    await settle()
    pick = true
    router.replace(card('two'))
    await settle()
    expect(ran).toEqual(['two'])
  })

  it('runs no pick once the router is closed', async () => {
    const ran: string[] = []
    const { fake, router } = world()
    router.open({
      id: 'card',
      actions: () => [action({ id: 'go', say: 'Go', risk: 'safe', run: () => void ran.push('go') })],
      view: () => text({ body: 'Card' }),
    })
    await settle()
    const go = fake.menuItems().find(item => item.name === 'Go')?.id ?? NaN
    router.close()
    fake.menu(go)
    await settle()
    expect(ran).toEqual([])
  })

  it('draws the screen an app moved on to while it was asked for the view of the one before, and takes picks for that one', async () => {
    const ran: string[] = []
    const { fake, menu, router } = world()
    const index = {
      id: 'index',
      actions: () => [action({ id: 'preview', say: 'Preview index', risk: 'safe', run: () => void ran.push('index') })],
      view: () => text({ body: 'Index' }),
    }
    let moved = false
    const recipe: Screen = {
      id: 'recipe',
      actions: () => [action({ id: 'preview', say: 'Preview recipe', risk: 'safe', run: () => void ran.push('recipe') })],
      view: () => {
        if (!moved) {
          moved = true
          router.replace(index)
        }
        return text({ body: 'Recipe' })
      },
    }
    router.open(recipe)
    await settle()
    expect(fake.lines()).toEqual(['Index'])
    expect(menu()).toContain('Preview index')
    fake.pick('Preview index')
    await settle(100)
    expect(ran).toEqual(['index'])
  })

  it('draws nothing more for a swipe once the router was closed from inside a draw', async () => {
    let close = false
    const watch = (event: Drawing) => {
      if (!close || event.at !== 'ask') return
      close = false
      router.close()
    }
    const { fake, glasses, router, shell } = world({ watch })
    router.open({
      id: 'log',
      view: () => text({ title: 'Log', body: Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`).join('\n'), end: true }),
    })
    await settle()
    close = true
    shell.redraw()
    await settle()
    const before = glasses.shown
    fake.up()
    await settle()
    expect(glasses.shown).toBe(before)
  })

  it('runs no pick from the menu of an earlier showing of a screen once that screen has been shown anew', async () => {
    const ran: string[] = []
    const { fake, router } = world()
    let record = 'old'
    const go = action({ id: 'go', say: 'Go', risk: 'safe', run: () => void ran.push(record) })
    const card = { id: 'card', actions: () => [go], view: () => text({ title: 'Card', body: record }) }
    router.open(card)
    await settle()
    const release = held(fake)
    record = 'new'
    router.replace(card)
    fake.pick('Go')
    await settle(0)
    expect(ran).toEqual([])
    release()
    await settle()
    fake.pick('Go')
    await settle(100)
    expect(ran).toEqual(['new'])
  })

  it('lays out after a swipe every text that came in the meantime, a shorter one too, not only the newest', async () => {
    const { fake, router, shell } = world()
    let lines = 30
    const body = () => Array.from({ length: lines }, (_, at) => `Line ${at + 1}`).join('\n')
    router.open({ id: 'log', view: () => text({ title: 'Log', body: body(), end: true }) })
    await settle()
    expect(fake.lines().at(-1)).toBe('Line 30')
    const release = held(fake)
    lines = 8
    shell.redraw()
    lines = 40
    shell.redraw()
    fake.up()
    release()
    await settle()
    expect(fake.lines().at(-1)).toBe('Line 40')
  })

  it('goes on drawing a screen, and taking its swipes, when the app itself ended the lifetime the screen was given', async () => {
    const lives: Lifetime[] = []
    let body = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`).join('\n')
    const { fake, router, shell } = world()
    router.open({ id: 'log', enter: life => void lives.push(life), view: () => text({ body }) })
    await settle()
    lives[0].end()
    body = body.replace('Line 1\n', 'First line\n')
    shell.redraw()
    await settle()
    expect(fake.lines()[0]).toBe('First line')
    fake.down()
    await settle()
    expect(fake.lines()[0]).toBe('Line 3')
    router.back()
    await settle()
    expect(fake.lines()[0]).toBe('People')
  })

  it('leaves a card an app drew on the glasses itself when the router is closed with nothing of the shell up', async () => {
    const { fake, glasses, router } = world()
    await settle()
    glasses.overlay('Paused')
    await settle()
    router.close()
    await settle()
    expect(fake.overlay()).toBe('Paused')
  })

  it('counts a swipe on the page the wearer saw when the screen has meanwhile turned to following its end', async () => {
    const { fake, router, shell } = world()
    const log = Array.from({ length: 30 }, (_, at) => `Line ${at + 1}`)
    let end = false
    router.open({ id: 'log', view: () => text({ title: 'Log', body: log.join('\n'), end }) })
    await settle()
    expect(fake.lines()[1]).toBe('Line 1')
    const release = held(fake)
    end = true
    shell.redraw()
    fake.down()
    release()
    await settle()
    expect(fake.lines()[1]).toBe('Line 3')
  })

  it('counts the first from the page the wearer saw and the second on from there, while more text is on its way too', async () => {
    const { fake, router, shell } = world()
    const log = Array.from({ length: 12 }, (_, at) => `Line ${at + 1}`)
    router.open({ id: 'log', view: () => text({ title: 'Log', body: log.join('\n'), end: true }) })
    await settle()
    expect(fake.lines()[1]).toBe('Line 4')
    const release = held(fake)
    for (let at = 13; at <= 24; at++) log.push(`Line ${at}`)
    shell.redraw()
    await settle(0)
    fake.up()
    fake.up()
    release()
    await settle()
    expect(fake.lines()[1]).toBe('Line 1')
  })
})

describe('a text that stays at its end, swiped down while more of it is on its way', () => {
  it('goes on following the end: the wearer was at the end of what they could see', async () => {
    const { fake, router, shell } = world()
    const log = Array.from({ length: 12 }, (_, at) => `Line ${at + 1}`)
    router.open({ id: 'log', view: () => text({ title: 'Log', body: log.join('\n'), end: true }) })
    await settle()
    let release = () => {}
    const waiting = new Promise<void>(go => (release = go))
    const real = fake.bridge.textContainerUpgrade
    fake.bridge.textContainerUpgrade = async upgrade => {
      await waiting
      return real(upgrade)
    }
    for (let at = 13; at <= 24; at++) log.push(`Line ${at}`)
    shell.redraw()
    await settle(0)
    fake.down()
    release()
    await settle()
    expect(fake.lines().at(-1)).toBe('Line 24')
    log.push('Line 25')
    shell.redraw()
    await settle()
    expect(fake.lines().at(-1)).toBe('Line 25')
  })
})

describe('a list', () => {
  it('moves the cursor with a swipe, in place, and stops at each end', async () => {
    const { fake, cursor } = world()
    await settle()
    fake.calls.length = 0
    fake.down()
    await settle()
    expect(cursor()).toBe('Ben')
    fake.down()
    fake.down()
    fake.down()
    await settle()
    expect(cursor()).toBe('Cy')
    fake.up()
    fake.up()
    fake.up()
    await settle()
    expect(cursor()).toBe('Ana')
    expect(fake.calls.filter(call => call === 'rebuild')).toEqual([])
  })

  it('runs its action on the item under the cursor with a tap', async () => {
    const { fake, ran } = world()
    await settle()
    fake.down()
    await settle()
    fake.tap()
    await settle()
    expect(ran).toEqual(['open Ben'])
    expect(fake.lines()[0]).toBe('Ben  ▼')
  })

  it('finds the cursor where it was left on the way back', async () => {
    const { fake, cursor } = world()
    await settle()
    fake.down()
    fake.down()
    await settle()
    fake.tap()
    await settle()
    fake.double()
    await settle()
    expect(cursor()).toBe('Cy')
  })

  it('does nothing on a tap when it is empty', async () => {
    const { fake, people, shell, ran } = world()
    people.length = 0
    shell.redraw()
    await settle()
    fake.tap()
    await settle()
    expect(ran).toEqual([])
    expect(fake.lines()).toEqual(['People', 'Nothing here'])
  })
})

describe('a text screen', () => {
  it('scrolls two lines with each swipe', async () => {
    const { fake } = world()
    await settle()
    fake.tap()
    await settle()
    const first = () =>
      fake
        .boxes()
        .find(box => box.name === 'body')!
        .text.split('\n')[0]
    expect(first()).toBe('Line 0')
    fake.down()
    await settle()
    expect(first()).toBe('Line 2')
    fake.up()
    fake.up()
    await settle()
    expect(first()).toBe('Line 0')
  })
})

describe('a screen of boxes', () => {
  const custom = (more: { blocked?: () => string | null } = {}) => {
    const made = world({
      home: ({ ran, refresh, open }) => {
        const count = action({ id: 'count', say: 'Count', risk: 'safe', run: () => void ran.push('count') })
        const older = action({ id: 'older', say: 'Older', risk: 'safe', blocked: more.blocked, run: () => void ran.push('older') })
        return {
          id: 'custom',
          actions: () => [refresh],
          view: () =>
            boxes([{ id: 'only', x: 0, y: 0, w: 576, h: 27, text: 'Custom' }], {
              on: { tap: count, up: older, down: { action: open, target: 'ben' } },
              pictures: [{ id: 'chart', x: 300, y: 54, w: 200, h: 100, key: 'a', data: new Uint8Array([7]) }],
            }),
        }
      },
      voice: { transcribe: async () => 'count' },
    })
    return made
  }

  it('draws the boxes and the pictures', async () => {
    const { fake } = custom()
    await settle()
    expect(fake.lines()).toEqual(['Custom'])
    expect(fake.pictures()).toEqual([{ name: 'chart', x: 300, y: 54, w: 200, h: 100, data: [7] }])
  })

  it('E9: runs the action the screen bound to a tap or a swipe, on its target when it has one', async () => {
    const { fake, ran } = custom()
    await settle()
    fake.tap()
    fake.up()
    fake.down()
    await settle()
    expect(ran).toEqual(['count', 'older', 'open Ben'])
  })

  it('says why when the action bound to a gesture cannot run', async () => {
    const { fake, ran, front } = custom({ blocked: () => 'Nothing older' })
    await settle()
    fake.up()
    await settle()
    expect(ran).toEqual([])
    expect(front()).toBe('Nothing older')
  })

  it("E9: keeps what a gesture runs out of Even's menu, and offers it to voice", async () => {
    const { fake, ran, menu } = custom()
    await settle()
    expect(menu()).toEqual(['Refresh', 'Go back', 'Go home'])
    fake.hold()
    await settle(50)
    fake.sound(tone(400))
    fake.sound(tone(400))
    fake.release()
    await settle()
    expect(ran).toEqual(['count'])
  })
})

describe('a tap while a redraw is on its way to the glasses', () => {
  const held = (fake: ReturnType<typeof fakeBridge>) => {
    const send = fake.bridge.textContainerUpgrade.bind(fake.bridge)
    let answer: (() => void) | undefined
    fake.bridge.textContainerUpgrade = async upgrade => {
      if (!answer) await new Promise<void>(done => (answer = done))
      return send(upgrade)
    }
    return () => answer!()
  }

  it('E15: runs no row of a list but the one the glasses show the cursor on', async () => {
    const { fake, cursor, ran } = world()
    await settle()
    const answer = held(fake)
    fake.down()
    await settle(0)
    expect(cursor()).toBe(names[0])
    fake.tap()
    await settle(0)
    expect(ran).toEqual([])
    answer()
    await settle()
    expect(cursor()).toBe(names[1])
    fake.tap()
    await settle()
    expect(ran).toEqual([`open ${names[1]}`])
  })

  it('E15: runs nothing while the glasses still show the list under the one just opened, whole, though both have the same row under the cursor', async () => {
    const { fake, open, ran, router } = world()
    await settle(0)
    const before = fake.calls.length
    router.open({ id: 'again', view: () => list({ title: 'Again', action: open }) })
    await settle(0)
    fake.tap()
    await settle(0)
    expect([ran, fake.calls.slice(before), fake.lines()[0]]).toEqual([[], [], 'People'])
    await settle()
    fake.tap()
    await settle()
    expect(ran).toEqual([`open ${names[0]}`])
  })

  it('E15: runs no row of a list while the glasses show a page the app drew on them itself', async () => {
    const { fake, glasses, ran, shell } = world()
    await settle()
    glasses.draw({ boxes: [{ id: 'own', x: 0, y: 0, w: 576, h: 27, text: 'Drawn by the app' }] })
    await settle()
    fake.tap()
    await settle()
    const over = [...ran]
    shell.redraw()
    await settle()
    fake.tap()
    await settle()
    expect([fake.lines().length > 0, over, ran]).toEqual([true, [], [`open ${names[0]}`]])
  })

  it('E15: runs no row when a tap comes as the move of the cursor is asked for: the glasses show the old row, and the tap would run the new one', async () => {
    let armed = false
    const made: { world?: ReturnType<typeof world> } = {}
    made.world = world({
      watch: event => {
        if (event.at !== 'ask' || !armed) return
        armed = false
        made.world?.fake.tap()
      },
    })
    const { fake, cursor, ran } = made.world
    await settle()
    armed = true
    fake.down()
    await settle()
    expect([armed, ran, cursor()]).toEqual([false, [], names[1]])
  })

  it('E15: draws a screen of boxes that leaves a gesture unbound by naming it with nothing, and runs nothing on it', async () => {
    const paused: string[] = []
    const pause = action({ id: 'pause', say: 'Pause', risk: 'safe', run: () => void paused.push('pause') })
    const on: { tap?: Action; up?: Action } = { up: pause }
    Object.assign(on, { tap: undefined })
    const { fake } = world({
      home: () => ({ id: 'timer', view: () => boxes([{ id: 'time', x: 0, y: 0, w: 200, h: 40, text: '10:00' }], { on }) }),
    })
    await settle()
    fake.tap()
    fake.up()
    await settle()
    expect([fake.lines(), paused]).toEqual([['10:00'], ['pause']])
  })

  it('E15: runs nothing on a gesture of a screen of boxes while the glasses show, whole, the frame that tied it to something else', async () => {
    const did: string[] = []
    const pause = action({ id: 'pause', say: 'Pause', risk: 'safe', run: () => void did.push('pause') })
    const resume = action({ id: 'resume', say: 'Resume', risk: 'safe', run: () => void did.push('resume') })
    let running = true
    const { fake, shell } = world({
      home: () => ({
        id: 'timer',
        view: () =>
          boxes(
            [
              { id: 'time', x: 0, y: 0, w: 200, h: 40, text: '10:00' },
              ...(running ? [] : [{ id: 'note', x: 0, y: 40, w: 200, h: 40, text: 'Paused' }]),
            ],
            { on: { tap: running ? pause : resume } },
          ),
      }),
    })
    await settle(0)
    const before = fake.calls.length
    running = false
    shell.redraw()
    await settle(0)
    fake.tap()
    await settle(0)
    expect([did, fake.calls.slice(before), fake.lines()]).toEqual([[], [], ['10:00']])
    await settle()
    fake.tap()
    await settle()
    expect(did).toEqual(['resume'])
  })

  it('E15: runs a gesture on the very target it was checked for, though the binding would name another when read again', async () => {
    const went: string[] = []
    const go = action({
      id: 'go',
      say: 'Go',
      risk: 'safe',
      targets: () => ['north', 'south'].map(id => ({ id, say: id, value: id })),
      run: to => void went.push(to),
    })
    let reads: string[] = ['north']
    const tap = {
      action: go,
      get target() {
        return reads.length > 1 ? (reads.shift() as string) : reads[0]
      },
    }
    const { fake } = world({
      home: () => ({ id: 'trail', view: () => boxes([{ id: 'to', x: 0, y: 0, w: 200, h: 40, text: 'North' }], { on: { tap } }) }),
    })
    await settle()
    reads = ['north', 'south']
    fake.tap()
    await settle()
    expect(went).toEqual(['north'])
  })

  it('E15: draws a screen of boxes whose gesture is given through a getter that later gives nothing: each draw reads it once', async () => {
    const pause = action({ id: 'pause', say: 'Pause', risk: 'safe', run: () => {} })
    let reads = 0
    const on = {
      get tap() {
        return ++reads > 2 ? undefined : pause
      },
    }
    const { fake } = world({
      home: () => ({ id: 'timer', view: () => boxes([{ id: 'time', x: 0, y: 0, w: 200, h: 40, text: '10:00' }], { on }) }),
    })
    await settle()
    expect([fake.lines(), reads]).toEqual([['10:00'], 1])
  })

  it('E15: runs a tap on a list on the very row it was checked for, though the row would name another when read again', async () => {
    const went: string[] = []
    let armed = false
    const northern = () => {
      let reads = 0
      return {
        get id() {
          return armed && reads++ === 1 ? 'south' : 'north'
        },
        say: 'North',
        value: 'north',
      }
    }
    const go: Action = action({
      id: 'go',
      say: 'Go',
      risk: 'safe',
      targets: () => ['north', 'south'].map(id => ({ id, say: id, value: id })),
      run: to => void went.push(to),
    })
    Object.defineProperty(go, 'targets', { value: () => [northern(), { id: 'south', say: 'South' }] })
    const { fake } = world({ home: () => ({ id: 'trail', view: () => list({ title: 'Trail', action: go }) }) })
    await settle()
    armed = true
    fake.tap()
    await settle()
    expect(went).toEqual(['north'])
  })

  it('E15: runs a tap on a list with the very action it was checked for, though the list would name another when read again', async () => {
    const did: string[] = []
    const targets = () => [{ id: 'note', say: 'Note', value: 'note' }]
    const open = action({ id: 'open', say: 'Open', risk: 'safe', targets, run: () => void did.push('open') })
    const remove = action({ id: 'remove', say: 'Remove', risk: 'safe', targets, run: () => void did.push('remove') })
    let armed = false
    let reads = 0
    const view = list({ title: 'Notes', action: open })
    Object.defineProperty(view, 'action', { get: () => (armed && reads++ === 1 ? remove : open) })
    const { fake } = world({ home: () => ({ id: 'notes', actions: () => [remove], view: () => view }) })
    await settle()
    armed = true
    fake.tap()
    await settle()
    expect(did).toEqual(['open'])
  })

  it('E15: reads nothing of a list on a tap when it has no row: there is nothing the tap could run', async () => {
    const made: { router?: Router } = {}
    let armed = false
    const open = action({ id: 'open', say: 'Open', risk: 'safe', targets: () => [], run: () => {} })
    const view = list({ title: 'Stock', action: open, empty: 'Nothing here' })
    Object.defineProperty(view, 'action', {
      get: () => {
        if (armed) made.router?.open({ id: 'details', view: () => text({ body: 'Details' }) })
        return open
      },
    })
    const { fake, router } = world({ home: () => ({ id: 'stock', view: () => view }) })
    made.router = router
    await settle()
    armed = true
    fake.tap()
    armed = false
    await settle()
    expect(fake.lines().join(' ')).not.toContain('Details')
  })

  it('E15: reads nothing of a binding for a touch it drops because the glasses show no whole frame', async () => {
    let reads = 0
    let label = 'Pause'
    const pause = action({
      id: 'pause',
      say: 'Pause',
      risk: 'safe',
      targets: () => [{ id: 'now', say: 'Now', value: 'now' }],
      run: () => {},
    })
    const tap = {
      action: pause,
      get target() {
        reads++
        return 'now'
      },
    }
    const { fake, shell } = world({
      home: () => ({ id: 'timer', view: () => boxes([{ id: 'time', x: 0, y: 0, w: 200, h: 40, text: label }], { on: { tap } }) }),
    })
    await settle()
    const answer = held(fake)
    label = 'Paused'
    shell.redraw()
    await settle(0)
    const before = reads
    fake.tap()
    await settle(0)
    const during = reads
    answer()
    await settle()
    expect(during - before).toBe(0)
  })

  it('E15: reads nothing of a row for a tap it drops because the glasses show no whole frame', async () => {
    let reads = 0
    let title = 'Trail'
    const go = action({ id: 'go', say: 'Go', risk: 'safe', targets: () => [{ id: 'north', say: 'North', value: 'north' }], run: () => {} })
    Object.defineProperty(go, 'targets', {
      value: () => [
        {
          get id() {
            reads++
            return 'north'
          },
          say: 'North',
        },
      ],
    })
    const { fake, shell } = world({ home: () => ({ id: 'trail', view: () => list({ title, action: go }) }) })
    await settle()
    const answer = held(fake)
    title = 'Trail north'
    shell.redraw()
    await settle(0)
    const before = reads
    fake.tap()
    await settle(0)
    const during = reads
    answer()
    await settle()
    expect(during - before).toBe(0)
  })

  it('E15: reads the action of a list once at a draw, for its rows, its menu and what a tap runs, so a tap runs the action whose rows are shown', async () => {
    const did: string[] = []
    const targets = () => [{ id: 'note', say: 'Note', value: 'note' }]
    const open = action({ id: 'open', say: 'Open', risk: 'safe', targets, run: () => void did.push('open') })
    const remove = action({ id: 'remove', say: 'Remove', risk: 'safe', targets, run: () => void did.push('remove') })
    let reads = 0
    const view = list({ title: 'Notes', action: open })
    Object.defineProperty(view, 'action', { get: () => (++reads === 3 ? remove : open) })
    const { fake } = world({ home: () => ({ id: 'notes', view: () => view }) })
    await settle()
    const atDraw = reads
    fake.tap()
    await settle()
    expect([atDraw, did]).toEqual([1, ['open']])
  })

  it('E15: asks the action a list has now, when the app put another of the same name in its place without a redraw: a blocked one says why and nothing runs', async () => {
    const went: string[] = []
    const rows = () => [{ id: 'north', say: 'North', value: 'north' }]
    const open = action({ id: 'go', say: 'Go', risk: 'safe', targets: rows, run: to => void went.push(to) })
    const closed = action({
      id: 'go',
      say: 'Go',
      risk: 'safe',
      targets: rows,
      blocked: () => 'Route closed',
      run: to => void went.push(`closed ${to}`),
    })
    const view = list({ title: 'Trail', action: open })
    const { fake, front } = world({ home: () => ({ id: 'trail', view: () => view }) })
    await settle()
    Object.assign(view, { action: closed })
    fake.tap()
    await settle(100)
    expect([went, front()]).toEqual([[], 'Route closed'])
  })

  it('E15: runs nothing on a gesture the frame on show ties to nothing, though the app has tied it to something since, without a redraw', async () => {
    const did: string[] = []
    const pause = action({ id: 'pause', say: 'Pause', risk: 'safe', run: () => void did.push('pause') })
    const on: { tap?: Action } = {}
    const { fake } = world({
      home: () => ({ id: 'timer', view: () => boxes([{ id: 'go', x: 0, y: 0, w: 200, h: 40, text: '10:00' }], { on }) }),
    })
    await settle()
    on.tap = pause
    fake.tap()
    await settle()
    expect(did).toEqual([])
  })

  it('runs what a screen of boxes ties a gesture to now, when the app tied it to something else without a redraw: the glasses show the frame last asked for, whole', async () => {
    const did: string[] = []
    const pause = action({ id: 'pause', say: 'Pause', risk: 'safe', run: () => void did.push('pause') })
    const resume = action({ id: 'resume', say: 'Resume', risk: 'safe', run: () => void did.push('resume') })
    const on: { tap: Action } = { tap: pause }
    const { fake } = world({
      home: () => ({ id: 'timer', view: () => boxes([{ id: 'go', x: 0, y: 0, w: 200, h: 40, text: 'Tap to toggle' }], { on }) }),
    })
    await settle()
    on.tap = resume
    fake.tap()
    await settle()
    expect(did).toEqual(['resume'])
  })

  it('runs the action a list has now on the row the glasses show, when the app put one of another name in its place without a redraw', async () => {
    const went: string[] = []
    const rows = () => [{ id: 'step', say: 'Step one', value: 'step' }]
    const open = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void went.push(`open ${to}`) })
    const read = action({ id: 'read', say: 'Read', risk: 'safe', targets: rows, run: to => void went.push(`read ${to}`) })
    const view = list({ title: 'Recipe', action: open })
    const { fake } = world({ home: () => ({ id: 'recipe', view: () => view }) })
    await settle()
    Object.assign(view, { action: read })
    fake.tap()
    await settle(100)
    expect(went).toEqual(['read step'])
  })

  it('E15: runs no row of a list while the glasses still show the frame of the action it had before, though the row has the same id under both', async () => {
    const went: string[] = []
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'north', say: 'Open North', value: 'north' }],
      run: to => void went.push(`open ${to}`),
    })
    const remove = action({
      id: 'remove',
      say: 'Remove',
      risk: 'safe',
      targets: () => [{ id: 'north', say: 'Remove North', value: 'north' }],
      run: to => void went.push(`remove ${to}`),
    })
    const view = list({ title: 'Trail', action: open })
    const { fake, shell } = world({ home: () => ({ id: 'trail', view: () => view }) })
    await settle()
    Object.assign(view, { action: remove })
    shell.redraw()
    fake.tap()
    await settle(100)
    const unseen = [...went]
    fake.tap()
    await settle(100)
    expect([unseen, went]).toEqual([[], ['remove north']])
  })

  it('E15: runs nothing on a tap while the glasses still show a list, though the screen now ties a tap of its boxes to an action and a target of the same names', async () => {
    const went: string[] = []
    const rows = () => [{ id: 'bin-a', say: 'Bin A', value: 'bin-a' }]
    const open = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void went.push(`row ${to}`) })
    const focus = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void went.push(`box ${to}`) })
    let focused = false
    const { fake, shell } = world({
      home: () => ({
        id: 'bins',
        view: () =>
          focused
            ? boxes([{ id: 'bin', x: 0, y: 0, w: 576, h: 27, text: 'Bin A, focused' }], { on: { tap: { action: focus, target: 'bin-a' } } })
            : list({ title: 'Bins', action: open }),
      }),
    })
    await settle()
    focused = true
    shell.redraw()
    fake.tap()
    await settle(100)
    const unseen = [...went]
    fake.tap()
    await settle(100)
    expect([unseen, went]).toEqual([[], ['box bin-a']])
  })

  it('E15: reads the id of the row under the cursor once at a draw, so what an app does at a second read cannot leave a tap with a row the glasses do not show', async () => {
    const made: { shell?: Shell } = {}
    const went: string[] = []
    let later = false
    let armed = false
    let reads = 0
    const first = {
      get id() {
        if (armed && ++reads === 2) {
          armed = false
          later = true
          made.shell?.redraw()
        }
        return 'a'
      },
      say: 'Row A',
      value: 'a',
    }
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [
        { id: 'a', say: 'Row A', value: 'a' },
        { id: 'b', say: 'Row B', value: 'b' },
      ],
      run: to => void went.push(`Row ${to.toUpperCase()}`),
    })
    Object.defineProperty(open, 'targets', { value: () => ((reads = 0), later ? [{ id: 'b', say: 'Row B' }] : [first]) })
    const { fake, cursor, shell } = world({ home: () => ({ id: 'rows', view: () => list({ title: 'Rows', action: open }) }) })
    made.shell = shell
    await settle()
    armed = true
    shell.redraw()
    await settle(100)
    armed = false
    fake.tap()
    await settle(100)
    expect(went).toEqual([cursor()])
  })

  it('E15: runs nothing on a tap when reading the view it was about to act on had the app ask for yet another frame: the binding is of a draw that is no longer the newest', async () => {
    const did: string[] = []
    const made: { shell?: Shell } = {}
    const keep = action({ id: 'keep', say: 'Keep', risk: 'safe', run: () => void did.push('keep') })
    const archive = action({ id: 'archive', say: 'Archive', risk: 'safe', run: () => void did.push('archive') })
    const viewFor = (chosen: Action) => boxes([{ id: 'control', x: 0, y: 0, w: 200, h: 40, text: chosen.say }], { on: { tap: chosen } })
    let view = viewFor(keep)
    let armed = false
    const { fake, shell } = world({ home: () => ({ id: 'home', view: () => view }) })
    made.shell = shell
    await settle()
    view = viewFor(archive)
    Object.defineProperty(view, 'kind', {
      get: () => {
        if (armed) {
          armed = false
          view = viewFor(keep)
          made.shell?.redraw()
        }
        return 'boxes'
      },
    })
    shell.redraw()
    armed = true
    const shown = fake.lines()
    fake.tap()
    await settle(100)
    expect([shown, did]).toEqual([['Keep'], []])
  })

  it('E15: runs nothing on a tap when reading what the view ties the tap to had the app ask for yet another frame', async () => {
    const did: string[] = []
    const made: { shell?: Shell } = {}
    let armed = false
    const keep = action({ id: 'keep', say: 'Keep', risk: 'safe', run: () => void did.push('keep') })
    const on = {
      get tap() {
        if (armed) {
          armed = false
          made.shell?.redraw()
        }
        return keep
      },
    }
    const { fake, shell } = world({
      home: () => ({ id: 'home', view: () => boxes([{ id: 'control', x: 0, y: 0, w: 200, h: 40, text: 'Keep' }], { on }) }),
    })
    made.shell = shell
    await settle()
    armed = true
    fake.tap()
    await settle(100)
    const first = [...did]
    fake.tap()
    await settle(100)
    expect([first, did]).toEqual([[], ['keep']])
  })

  it.each([
    ['what kind of view it is', 'kind'],
    ['the action of the list', 'action'],
  ] as const)('E15: runs no row on a tap when reading %s had the app ask for yet another frame', async (_what, read) => {
    const made: { shell?: Shell } = {}
    let armed = false
    const { fake, open, ran, shell } = world({
      home: ({ open: action }) => {
        const view = list({ title: 'People', action })
        const real = (view as unknown as Record<string, unknown>)[read]
        Object.defineProperty(view, read, {
          get: () => {
            if (armed) {
              armed = false
              made.shell?.redraw()
            }
            return real
          },
        })
        return { id: 'people', view: () => view }
      },
    })
    made.shell = shell
    await settle()
    armed = true
    fake.tap()
    await settle(100)
    const first = [...ran]
    fake.tap()
    await settle(100)
    expect([open.id, first, ran]).toEqual(['open', [], [`open ${names[0]}`]])
  })

  it.each([
    [
      'what a screen of boxes ties the tap to',
      (redraws: () => boolean, counts: () => void, keep: Action) => {
        const on = {}
        Object.defineProperty(on, 'tap', { get: () => (counts(), keep), enumerable: true })
        const view = boxes([{ id: 'control', x: 0, y: 0, w: 200, h: 40, text: 'Keep' }], { on })
        Object.defineProperty(view, 'kind', { get: () => (redraws(), 'boxes') })
        return view
      },
    ],
    [
      'the action of a list',
      (redraws: () => boolean, counts: () => void, _keep: Action, open: Action) => {
        const view = list({ title: 'People', action: open })
        Object.defineProperty(view, 'action', { get: () => (counts(), open) })
        Object.defineProperty(view, 'kind', { get: () => (redraws(), 'list') })
        return view
      },
    ],
  ])(
    'E15: reads no more of a view at a tap, not %s, once reading what kind it is had the app ask for yet another frame',
    async (_what, viewOf) => {
      const made: { shell?: Shell } = {}
      let armed = false
      let reads = 0
      const keep = action({ id: 'keep', say: 'Keep', risk: 'safe', run: () => {} })
      const redraws = () => armed && ((armed = false), made.shell?.redraw(), true)
      const { fake, shell } = world({
        home: ({ open }) => {
          const view = viewOf(redraws, () => void reads++, keep, open)
          return { id: 'home', view: () => view }
        },
      })
      made.shell = shell
      await settle()
      const before = reads
      armed = true
      fake.tap()
      const during = reads - before
      await settle(100)
      expect([armed, during]).toEqual([false, 1])
    },
  )

  it('E15: runs nothing on a tap that comes while the shell is asking for a frame, though the screen already ties the tap to something else: the glasses show the frame before', async () => {
    const did: string[] = []
    const made: { fake?: ReturnType<typeof fakeBridge> } = {}
    let armed = false
    let label = 'Open'
    const open = action({ id: 'open', say: 'Open', risk: 'safe', run: () => void did.push('open') })
    const remove = action({ id: 'remove', say: 'Remove', risk: 'safe', run: () => void did.push('remove') })
    const on: { tap: Action } = { tap: open }
    const { fake, shell } = world({
      watch: event => {
        if (event.at !== 'ask' || !armed) return
        armed = false
        made.fake?.tap()
      },
      home: () => ({ id: 'home', view: () => boxes([{ id: 'control', x: 0, y: 0, w: 200, h: 40, text: label }], { on }) }),
    })
    made.fake = fake
    await settle()
    on.tap = remove
    label = 'Remove'
    armed = true
    shell.redraw()
    await settle(100)
    expect([armed, did]).toEqual([false, []])
  })

  it('E15: runs nothing on a tap that comes while the app is asked for the view of a redraw, though the screen already ties the tap to something else', async () => {
    const did: string[] = []
    const made: { fake?: ReturnType<typeof fakeBridge> } = {}
    let armed = false
    let label = 'Open'
    const open = action({ id: 'open', say: 'Open', risk: 'safe', run: () => void did.push('open') })
    const remove = action({ id: 'remove', say: 'Remove', risk: 'safe', run: () => void did.push('remove') })
    const on: { tap: Action } = { tap: open }
    const { fake, shell } = world({
      home: () => ({
        id: 'home',
        view: () => {
          if (armed) {
            armed = false
            made.fake?.tap()
          }
          return boxes([{ id: 'control', x: 0, y: 0, w: 200, h: 40, text: label }], { on })
        },
      }),
    })
    made.fake = fake
    await settle()
    on.tap = remove
    label = 'Remove'
    armed = true
    shell.redraw()
    await settle(100)
    expect([armed, did]).toEqual([false, []])
  })

  it('E15: reads no binding of a gesture at a tap once reading what the view ties gestures to had the app ask for yet another frame', async () => {
    const made: { shell?: Shell } = {}
    let armed = false
    let taps = 0
    const keep = action({ id: 'keep', say: 'Keep', risk: 'safe', run: () => {} })
    const on = {}
    Object.defineProperty(on, 'tap', { enumerable: true, get: () => (taps++, keep) })
    const view = boxes([{ id: 'control', x: 0, y: 0, w: 200, h: 40, text: 'Keep' }], { on })
    Object.defineProperty(view, 'on', {
      get: () => {
        if (armed) {
          armed = false
          made.shell?.redraw()
        }
        return on
      },
    })
    const { fake, shell } = world({ home: () => ({ id: 'home', view: () => view }) })
    made.shell = shell
    await settle()
    armed = true
    const before = taps
    fake.tap()
    const during = taps - before
    await settle(100)
    expect([armed, during]).toEqual([false, 1])
  })

  it('E15: runs no row on a tap that comes as the glasses are about to be sent a redraw of the list, from whoever watches the calls', async () => {
    const made: { fake?: ReturnType<typeof fakeBridge> } = {}
    let armed = false
    const { fake, people, ran, shell } = world({
      watch: event => {
        if (event.at !== 'call' || !armed) return
        armed = false
        made.fake?.tap()
      },
    })
    made.fake = fake
    await settle()
    people[1] = 'Bea'
    armed = true
    shell.redraw()
    await settle(100)
    expect([armed, ran]).toEqual([false, []])
  })

  it('E15: reads no action of a list at a tap once reading what kind of view it is, on the way to the row, had the app open another screen', async () => {
    const made: { router?: Router } = {}
    let armed = false
    let kinds = 0
    let actions = 0
    const { fake, router } = world({
      home: ({ open }) => {
        const view = list({ title: 'People', action: open })
        Object.defineProperty(view, 'action', { get: () => (actions++, open) })
        Object.defineProperty(view, 'kind', {
          get: () => {
            if (armed && ++kinds === 1) {
              armed = false
              made.router?.open({ id: 'other', view: () => text({ body: 'Other' }) })
            }
            return 'list'
          },
        })
        return { id: 'people', view: () => view }
      },
    })
    made.router = router
    await settle()
    const before = actions
    armed = true
    fake.tap()
    const during = actions - before
    await settle(100)
    expect([armed, during]).toEqual([false, 0])
  })

  it('E15: takes what a gesture is tied to as one thing: the target it read with the action stays, also when reading the action changed the binding', async () => {
    const did: string[] = []
    const keep = action({
      id: 'keep',
      say: 'Keep',
      risk: 'safe',
      targets: () => [{ id: 'one', say: 'One', value: 'one' }],
      run: to => void did.push(to),
    })
    const tie: { action?: Action; target: string } = { target: 'one' }
    const tied = () =>
      Object.defineProperty(tie, 'action', {
        configurable: true,
        enumerable: true,
        get: () => {
          if (armed) delete tie.action
          return keep
        },
      })
    let armed = false
    tied()
    const { fake } = world({
      home: () => ({
        id: 'home',
        view: () =>
          boxes([{ id: 'control', x: 0, y: 0, w: 200, h: 40, text: 'Keep' }], { on: { tap: tie as { action: Action; target: string } } }),
      }),
    })
    await settle()
    armed = true
    fake.tap()
    await settle(100)
    expect(did).toEqual(['one'])
  })

  it.each([
    ['whoever watches is told the frame is asked for', 'ask'],
    ['the app is asked for the view of the redraw', 'view'],
  ] as const)(
    'E15: reads nothing of the view on show at a tap it drops because it came as %s, not what kind of view it is either',
    async (_why, at) => {
      const made: { fake?: ReturnType<typeof fakeBridge> } = {}
      let armed = false
      let kinds = 0
      let during = -1
      let label = 'Play'
      const play = action({ id: 'play', say: 'Play', risk: 'safe', run: () => {} })
      const taps = () => {
        if (!armed) return
        armed = false
        const before = kinds
        made.fake?.tap()
        during = kinds - before
      }
      const counted = () => {
        const view = boxes([{ id: 'state', x: 0, y: 0, w: 576, h: 27, text: label }], { on: { tap: play } })
        Object.defineProperty(view, 'kind', { get: () => (kinds++, 'boxes') })
        return view
      }
      const { fake, shell } = world({
        watch: event => void (event.at === 'ask' && at === 'ask' && taps()),
        home: () => ({ id: 'player', view: () => (at === 'view' && taps(), counted()) }),
      })
      made.fake = fake
      await settle()
      label = 'Pause'
      armed = true
      shell.redraw()
      await settle(100)
      expect([armed, during]).toEqual([false, 0])
    },
  )

  it('E15: reads what a view ties gestures to no second time at a tap once reading what kind of view it is had the app ask for yet another frame', async () => {
    const made: { shell?: Shell } = {}
    let armed = false
    let ons = 0
    const keep = action({ id: 'keep', say: 'Keep', risk: 'safe', run: () => {} })
    const on = { tap: keep }
    const view = boxes([{ id: 'control', x: 0, y: 0, w: 200, h: 40, text: 'Keep' }], { on })
    Object.defineProperty(view, 'on', { get: () => (ons++, on) })
    Object.defineProperty(view, 'kind', {
      get: () => {
        if (armed) {
          armed = false
          made.shell?.redraw()
        }
        return 'boxes'
      },
    })
    const { fake, shell } = world({ home: () => ({ id: 'home', view: () => view }) })
    made.shell = shell
    await settle()
    armed = true
    const before = ons
    fake.tap()
    const during = ons - before
    await settle(100)
    expect([armed, during]).toEqual([false, 1])
  })

  it.each([
    ['what the tap is tied to', 'binding'],
    ['the action it is tied to', 'action'],
    ['the target it is tied to', 'target'],
  ] as const)(
    'E15: reads no more of a binding at a tap, and runs nothing, once reading %s had the app ask for yet another frame',
    async (_what, at) => {
      const made: { shell?: Shell } = {}
      const did: string[] = []
      const read: string[] = []
      let armed = false
      const keep = action({
        id: 'keep',
        say: 'Keep',
        risk: 'safe',
        targets: () => [{ id: 'one', say: 'One', value: 'one' }],
        run: () => void did.push('keep'),
      })
      const redraws = (now: string) => {
        read.push(now)
        if (armed && now === at) {
          armed = false
          made.shell?.redraw()
        }
      }
      const tie = {
        get action() {
          redraws('action')
          return keep
        },
        get target() {
          redraws('target')
          return 'one'
        },
      }
      const on = {}
      Object.defineProperty(on, 'tap', { enumerable: true, get: () => (redraws('binding'), tie) })
      const { fake, shell } = world({
        home: () => ({ id: 'home', view: () => boxes([{ id: 'control', x: 0, y: 0, w: 200, h: 40, text: 'Keep' }], { on }) }),
      })
      made.shell = shell
      await settle()
      read.length = 0
      armed = true
      fake.tap()
      const order = ['binding', 'action', 'target']
      const atTheTap = read.slice(0, order.indexOf(at) + 1)
      await settle(100)
      expect([armed, atTheTap, read.slice(atTheTap.length), did]).toEqual([
        false,
        order.slice(0, order.indexOf(at) + 1),
        ['binding', 'action', 'target'],
        [],
      ])
    },
  )

  it('E15: runs no row on a tap when reading the id of the row had the app ask for yet another frame', async () => {
    const made: { shell?: Shell } = {}
    const went: string[] = []
    let armed = false
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'rope', say: 'Rope', value: 'rope' }],
      run: to => void went.push(to),
    })
    Object.defineProperty(open, 'targets', {
      value: () => [
        {
          get id() {
            if (armed) {
              armed = false
              made.shell?.redraw()
            }
            return 'rope'
          },
          say: 'Rope',
        },
      ],
    })
    const { fake, shell } = world({ home: () => ({ id: 'stock', view: () => list({ title: 'Stock', action: open }) }) })
    made.shell = shell
    await settle()
    armed = true
    fake.tap()
    await settle(100)
    expect([armed, went]).toEqual([false, []])
  })

  it('E15: runs no row on a tap that comes while the shell is asking for a frame, though the list already has another action: the glasses show the frame before', async () => {
    const went: string[] = []
    const made: { fake?: ReturnType<typeof fakeBridge> } = {}
    let armed = false
    const rows = (say: string) => () => [{ id: 'north', say, value: 'north' }]
    const open = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows('Open North'), run: to => void went.push(`open ${to}`) })
    const remove = action({
      id: 'remove',
      say: 'Remove',
      risk: 'safe',
      targets: rows('Remove North'),
      run: to => void went.push(`remove ${to}`),
    })
    const view = list({ title: 'Trail', action: open })
    const { fake, shell } = world({
      watch: event => {
        if (event.at !== 'ask' || !armed) return
        armed = false
        made.fake?.tap()
      },
      home: () => ({ id: 'trail', view: () => view }),
    })
    made.fake = fake
    await settle()
    Object.assign(view, { action: remove })
    armed = true
    shell.redraw()
    await settle(100)
    expect([armed, went]).toEqual([false, []])
  })

  it('E15: reads no target of a binding at a tap once reading the binding had the app ask for yet another frame', async () => {
    const made: { shell?: Shell } = {}
    let armed = false
    let targets = 0
    const keep = action({ id: 'keep', say: 'Keep', risk: 'safe', targets: () => [{ id: 'one', say: 'One', value: 'one' }], run: () => {} })
    const on = {}
    Object.defineProperty(on, 'tap', {
      enumerable: true,
      get: () => {
        if (!armed) return { action: keep, target: 'one' }
        armed = false
        made.shell?.redraw()
        return {
          action: keep,
          get target() {
            targets++
            return 'one'
          },
        }
      },
    })
    const { fake, shell } = world({
      home: () => ({ id: 'home', view: () => boxes([{ id: 'control', x: 0, y: 0, w: 200, h: 40, text: 'Keep' }], { on }) }),
    })
    made.shell = shell
    await settle()
    armed = true
    fake.tap()
    await settle(100)
    expect([armed, targets]).toEqual([false, 0])
  })

  it('E15: reads no id of a row at a tap once reading the action of the list had the app ask for yet another frame', async () => {
    const made: { shell?: Shell } = {}
    let armed = false
    let ids = 0
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'rope', say: 'Rope', value: 'rope' }],
      run: () => {},
    })
    Object.defineProperty(open, 'targets', {
      value: () => [
        {
          get id() {
            ids++
            return 'rope'
          },
          say: 'Rope',
        },
      ],
    })
    const view = list({ title: 'Stock', action: open })
    Object.defineProperty(view, 'action', {
      get: () => {
        if (armed) {
          armed = false
          made.shell?.redraw()
        }
        return open
      },
    })
    const { fake, shell } = world({ home: () => ({ id: 'stock', view: () => view }) })
    made.shell = shell
    await settle()
    armed = true
    const before = ids
    fake.tap()
    const during = ids - before
    await settle(100)
    expect([armed, during]).toEqual([false, 1])
  })

  it('E15: runs nothing of a new frame on a tap that comes as the shell reads what kind of view it asked for, after it asked: the glasses still show the frame before', async () => {
    const did: string[] = []
    const made: { fake?: ReturnType<typeof fakeBridge> } = {}
    let armed = false
    let asked = false
    let paused = false
    const play = action({ id: 'play', say: 'Play', risk: 'safe', run: () => void did.push('play') })
    const pause = action({ id: 'pause', say: 'Pause', risk: 'safe', run: () => void did.push('pause') })
    const { fake, shell } = world({
      watch: event => void (event.at === 'ask' && armed && (asked = true)),
      home: () => ({
        id: 'player',
        view: () => {
          if (!paused) return boxes([{ id: 'state', x: 0, y: 0, w: 576, h: 27, text: 'Play' }], { on: { tap: play } })
          const view = boxes([{ id: 'state', x: 0, y: 0, w: 576, h: 27, text: 'Pause' }], { on: { tap: pause } })
          Object.defineProperty(view, 'kind', {
            get: () => {
              if (asked) {
                asked = armed = false
                made.fake?.tap()
              }
              return 'boxes'
            },
          })
          return view
        },
      }),
    })
    made.fake = fake
    await settle()
    paused = armed = true
    shell.redraw()
    await settle(100)
    expect([fake.lines(), did]).toEqual([['Pause'], []])
  })

  it('E15: runs no row on a tap that comes right after the swipe that moved the cursor, before the glasses were sent the move', async () => {
    const { fake, ran } = world()
    await settle()
    fake.down()
    fake.tap()
    await settle(100)
    expect(ran).toEqual([])
  })

  it('E15: runs no row of a list whose action changed the screen as the tap read it: the tap was for the list', async () => {
    const made: { router?: Router } = {}
    const went: string[] = []
    let armed = false
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'rope', say: 'Rope', value: 'rope' }],
      run: to => void went.push(to),
    })
    const view = list({ title: 'Stock', action: open })
    Object.defineProperty(view, 'action', {
      get: () => {
        if (armed) made.router?.open({ id: 'details', view: () => text({ body: 'Details' }) })
        return open
      },
    })
    const { fake, router } = world({ home: () => ({ id: 'stock', view: () => view }) })
    made.router = router
    await settle()
    armed = true
    fake.tap()
    armed = false
    await settle(100)
    expect([went, fake.lines()]).toEqual([[], ['Details']])
  })

  it('E15: reads nothing of a list on a tap while the glasses show it with no row, though the app has put a row into the very rows it gave, without a redraw', async () => {
    const made: { router?: Router } = {}
    let armed = false
    const rows: Array<{ id: string; say: string; private: boolean }> = []
    const open = action({ id: 'open', say: 'Open', risk: 'safe', targets: () => [], run: () => {} })
    Object.defineProperty(open, 'targets', { value: () => rows })
    const view = list({ title: 'Stock', action: open, empty: 'Nothing here' })
    Object.defineProperty(view, 'action', {
      get: () => {
        if (armed) made.router?.open({ id: 'details', view: () => text({ body: 'Details' }) })
        return open
      },
    })
    const { fake, router } = world({ home: () => ({ id: 'stock', view: () => view }) })
    made.router = router
    await settle()
    rows.push({ id: 'rope', say: 'Rope', private: false })
    armed = true
    fake.tap()
    armed = false
    await settle()
    expect(fake.lines().join(' ')).not.toContain('Details')
  })

  it('E15: reads nothing of a list on a tap while the glasses show it with no row, though its first row is on its way to them', async () => {
    let reads = 0
    const stock: string[] = []
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => stock.map(item => ({ id: item, say: item, value: item })),
      run: () => {},
    })
    const view = list({ title: 'Stock', action: open, empty: 'Nothing here' })
    Object.defineProperty(view, 'action', { get: () => (reads++, open) })
    const { fake, shell } = world({ home: () => ({ id: 'stock', view: () => view }) })
    await settle()
    stock.push('rope')
    shell.redraw()
    const before = reads
    fake.tap()
    expect(reads).toBe(before)
  })

  it('E15: runs the gesture a screen of boxes gives through a getter, once the glasses show its frame whole', async () => {
    const paused: string[] = []
    const pause = action({ id: 'pause', say: 'Pause', risk: 'safe', run: () => void paused.push('pause') })
    class Controls {
      get tap() {
        return pause
      }
    }
    const { fake } = world({
      home: () => ({ id: 'timer', view: () => boxes([{ id: 'time', x: 0, y: 0, w: 200, h: 40, text: '10:00' }], { on: new Controls() }) }),
    })
    await settle()
    fake.tap()
    await settle()
    expect(paused).toEqual(['pause'])
  })

  it('E15: runs the row the glasses show also when its frame was asked for from inside the telling of an older one', async () => {
    let once = false
    const made: { world?: ReturnType<typeof world> } = {}
    made.world = world({
      watch: event => {
        if (event.at !== 'ask' || !once || !made.world) return
        once = false
        made.world.people.unshift('Zed')
        made.world.shell.redraw()
      },
    })
    const { fake, ran, shell } = made.world
    await settle()
    once = true
    shell.redraw()
    await settle()
    fake.tap()
    await settle()
    expect(ran).toEqual(['open Zed'])
  })

  it('E15: runs nothing while a redraw is being written, even one that leaves the row as it is: the glasses show a mix of two frames', async () => {
    const { fake, ran, people, shell } = world()
    await settle()
    const answer = held(fake)
    people.push('Dee')
    shell.redraw()
    await settle(0)
    fake.tap()
    await settle(0)
    expect(ran).toEqual([])
    answer()
    await settle()
    expect(fake.lines().join(' ')).toContain('Dee')
    fake.tap()
    await settle()
    expect(ran).toEqual([`open ${names[0]}`])
  })

  it('E15: runs nothing while the marker of a list has moved and its rows have not: the same row is under the cursor in both frames, not in the mix', async () => {
    const { fake, ran, people } = world()
    await settle()
    const send = fake.bridge.textContainerUpgrade.bind(fake.bridge)
    let writes = 0
    let answer: (() => void) | undefined
    fake.bridge.textContainerUpgrade = async upgrade => {
      if (++writes === 2) await new Promise<void>(done => (answer = done))
      return send(upgrade)
    }
    people.splice(0, 2, names[1], names[0])
    fake.down()
    await settle(0)
    expect(answer).toBeDefined()
    fake.tap()
    await settle(0)
    expect(ran).toEqual([])
    answer!()
    await settle()
    fake.tap()
    await settle()
    expect(ran).toEqual([`open ${names[0]}`])
  })

  it('E15: runs nothing on a gesture of a screen of boxes that the screen on show ties to something else', async () => {
    let playing = false
    const { fake, ran, shell } = world({
      home: ({ ran }) => {
        const play = action({ id: 'play', say: 'Play', risk: 'safe', run: () => void ran.push('play') })
        const pause = action({ id: 'pause', say: 'Pause', risk: 'safe', run: () => void ran.push('pause') })
        return {
          id: 'player',
          actions: () => [],
          view: () =>
            boxes([{ id: 'only', x: 0, y: 0, w: 576, h: 27, text: playing ? 'Playing' : 'Stopped' }], {
              on: { tap: playing ? pause : play },
            }),
        }
      },
    })
    await settle()
    const answer = held(fake)
    playing = true
    shell.redraw()
    await settle(0)
    expect(fake.lines()).toEqual(['Stopped'])
    fake.tap()
    await settle(0)
    expect(ran).toEqual([])
    answer()
    await settle()
    expect(fake.lines()).toEqual(['Playing'])
    fake.tap()
    await settle()
    expect(ran).toEqual(['pause'])
  })

  it('E15: runs nothing while a frame between the one answered and the newest may be partly on show', async () => {
    let playing = false
    const { fake, ran, shell } = world({
      home: ({ ran }) => {
        const play = action({ id: 'play', say: 'Play', risk: 'safe', run: () => void ran.push('play') })
        const pause = action({ id: 'pause', say: 'Pause', risk: 'safe', run: () => void ran.push('pause') })
        return {
          id: 'player',
          actions: () => [],
          view: () =>
            boxes(
              [
                { id: 'label', x: 0, y: 0, w: 576, h: 27, text: playing ? 'Pause' : 'Play' },
                { id: 'state', x: 0, y: 27, w: 576, h: 27, text: playing ? 'Playing' : 'Stopped' },
              ],
              { on: { tap: playing ? pause : play } },
            ),
        }
      },
    })
    await settle()
    const send = fake.bridge.textContainerUpgrade.bind(fake.bridge)
    let writes = 0
    let answer: (() => void) | undefined
    fake.bridge.textContainerUpgrade = async upgrade => {
      if (++writes === 2) await new Promise<void>(done => (answer = done))
      return send(upgrade)
    }
    playing = true
    shell.redraw()
    await settle(0)
    expect(fake.lines()).toEqual(['Pause', 'Stopped'])
    playing = false
    shell.redraw()
    fake.tap()
    await settle(0)
    expect(ran).toEqual([])
    answer!()
    await settle()
    expect(fake.lines()).toEqual(['Play', 'Stopped'])
    fake.tap()
    await settle()
    expect(ran).toEqual(['play'])
  })

  const player = (shows: () => { text: string; picture: string; playing: boolean }) =>
    world({
      home: ({ ran }) => {
        const play = action({ id: 'play', say: 'Play', risk: 'safe', run: () => void ran.push('play') })
        const pause = action({ id: 'pause', say: 'Pause', risk: 'safe', run: () => void ran.push('pause') })
        return {
          id: 'player',
          actions: () => [],
          view: () =>
            boxes([{ id: 'status', x: 0, y: 0, w: 576, h: 27, text: shows().text }], {
              on: { tap: shows().playing ? pause : play },
              pictures: [
                { id: 'button', x: 300, y: 54, w: 200, h: 100, key: shows().picture, data: new Uint8Array([shows().picture.length]) },
              ],
            }),
        }
      },
    })

  it('E15: runs nothing while a picture of a frame between the one answered and the newest may be on show', async () => {
    let now = { text: 'Song', picture: 'play', playing: false }
    const { fake, ran, shell } = player(() => now)
    await settle()
    const hang = fake.bridge.updateImageRawData.bind(fake.bridge)
    let answer: (() => void) | undefined
    fake.bridge.updateImageRawData = async update => {
      const result = await hang(update)
      if (!answer) await new Promise<void>(done => (answer = done))
      return result
    }
    now = { text: 'Song', picture: 'pause', playing: true }
    shell.redraw()
    await settle(0)
    expect(answer).toBeDefined()
    now = { text: 'Song', picture: 'play', playing: false }
    shell.redraw()
    fake.tap()
    await settle(0)
    expect(ran).toEqual([])
    answer!()
    await settle()
    fake.tap()
    await settle()
    expect(ran).toEqual(['play'])
  })

  it('still runs what a tap is tied to while newer frames are asked for and none of them is sent yet: the glasses show the old one whole', async () => {
    let now = { text: 'One', picture: 'play', playing: false }
    const { fake, ran, shell } = player(() => now)
    await settle()
    now = { text: 'One', picture: 'play', playing: true }
    shell.redraw()
    now = { text: 'Two', picture: 'play', playing: false }
    shell.redraw()
    fake.tap()
    await settle()
    expect(ran).toEqual(['play'])
    expect(fake.lines()).toEqual(['Two'])
  })

  it('E15: runs nothing on a tap of an empty list, also when the screen is on its way to tying a tap to that action', async () => {
    let listed = true
    const { fake, ran, shell } = world({
      home: ({ refresh }) => ({
        id: 'home',
        actions: () => [],
        view: () =>
          listed
            ? list({ title: 'Home', action: refresh })
            : boxes([{ id: 'only', x: 0, y: 0, w: 576, h: 27, text: 'Refresh' }], { on: { tap: refresh } }),
      }),
    })
    await settle()
    fake.refuse('rebuild', 100)
    listed = false
    shell.redraw()
    await settle(0)
    fake.tap()
    await settle(0)
    expect(ran).toEqual([])
  })
})

describe('a double tap', () => {
  it('goes back, and from the home screen asks Even to close the app', async () => {
    const { fake, router } = world()
    await settle()
    router.open({ id: 'about', view: () => text({ body: 'Earshot' }) })
    fake.double()
    expect(router.depth).toBe(1)
    expect(fake.exits).toEqual([])
    fake.double()
    await settle()
    expect(fake.exits).toEqual([1])
  })
})

describe("Even's menu", () => {
  it("lists the screen's and the app's other actions, without the one a tap runs", async () => {
    const about = action({ id: 'about', say: 'About', risk: 'safe', run: () => {} })
    const { menu } = world({ appActions: () => [about] })
    await settle()
    expect(menu()).toEqual(['Refresh', 'About', 'Go back', 'Go home'])
  })

  it('runs the action that is picked', async () => {
    const { fake, ran } = world()
    await settle()
    fake.pick('Refresh')
    await settle()
    expect(ran).toEqual(['refresh'])
  })

  it('asks which one when the picked action needs a target, then runs it on the one tapped', async () => {
    const { fake, ran, router, cursor } = world({
      home: ({ open, refresh }) => ({ id: 'plain', actions: () => [open, refresh], view: () => text({ title: 'Home', body: 'Hello' }) }),
    })
    await settle()
    fake.pick('Open')
    await settle()
    expect(fake.lines()).toEqual(['Open', '> Ana', 'Ben', 'Cy'])
    fake.down()
    await settle()
    expect(cursor()).toBe('Ben')
    fake.tap()
    await settle()
    expect(ran).toEqual(['open Ben'])
    expect(router.depth).toBe(2)
    expect(router.current.id).toBe('person')
  })

  it('keeps the same number for an action on every screen, so a pick from an old menu cannot run another', async () => {
    const { fake, router, ran, front } = world()
    await settle()
    const refreshItem = fake.menuItems().find(item => item.name === 'Refresh')!.id
    router.open({
      id: 'other',
      actions: () => [action({ id: 'delete', say: 'Delete', risk: 'safe', run: () => void ran.push('delete') })],
      view: () => text({ body: 'x' }),
    })
    await settle()
    expect(fake.menuItems().find(item => item.name === 'Delete')!.id).not.toBe(refreshItem)
    fake.menu(refreshItem)
    await settle()
    expect(ran).toEqual([])
    expect(front()).toBe('Not available here')
  })

  it('ignores a pick from the menu of a screen that is no longer the current one, while the glasses still show it', async () => {
    const { fake, ran, router } = world()
    await settle()
    const refresh = fake.menuItems().find(item => item.name === 'Refresh')!
    router.open({
      id: 'other',
      actions: () => [action({ id: 'refresh', say: 'Refresh', risk: 'safe', run: () => void ran.push('other refresh') })],
      view: () => text({ body: 'Other' }),
    })
    fake.menu(refresh.id)
    await settle()
    expect(ran).toEqual([])
    fake.menu(refresh.id)
    await settle()
    expect(ran).toEqual(['other refresh'])
  })

  it('folds what is over ten into a list behind More', async () => {
    const many = Array.from({ length: 12 }, (_, n) => action({ id: `a${n}`, say: `Action ${n}`, risk: 'safe', run: () => {} }))
    const { fake, menu, ran } = world({
      home: () => ({
        id: 'many',
        actions: () => [...many.slice(0, 11), action({ id: 'last', say: 'Last', risk: 'safe', run: () => void ran.push('last') })],
        view: () => text({ body: 'x' }),
      }),
    })
    await settle()
    expect(menu()).toEqual([...many.slice(0, 9).map(a => a.say), 'More…'])
    fake.pick('More…')
    await settle()
    expect(fake.lines()).toEqual(['More…', '> Action 9', 'Action 10', 'Last', 'Go back', 'Go home'])
    fake.down()
    fake.down()
    await settle()
    fake.tap()
    await settle()
    expect(ran).toEqual(['last'])
    expect(fake.lines()).toEqual(['x'])
  })
})

describe('an action that cannot run', () => {
  const blockedHome = (why: () => string | null) => () => ({
    id: 'home',
    actions: () => [action({ id: 'send', say: 'Send', risk: 'safe', blocked: why, run: () => {} })],
    view: () => text({ title: 'Home', body: 'Hello' }),
  })

  it('says why over the dimmed page, for a few seconds', async () => {
    const { fake, front } = world({ home: blockedHome(() => 'Watch only') })
    await settle()
    fake.pick('Send')
    await settle()
    expect(front()).toBe('Watch only')
    expect(fake.boxes().find(box => box.name === 'body')!.brightness).toBe(OVERLAY_DIM)
    await settle(3_000)
    expect(front()).toBe('')
    expect(fake.boxes().find(box => box.name === 'body')!.brightness).toBe(4)
  })

  it('takes the notice away at the next tap or swipe', async () => {
    const { fake, front } = world({ home: blockedHome(() => 'Watch only') })
    await settle()
    fake.pick('Send')
    await settle()
    fake.down()
    await settle()
    expect(front()).toBe('')
  })

  it('E15: runs nothing on a tap or a swipe that takes a notice away: the notice covered the rows it would have chosen from', async () => {
    const { fake, front, cursor, ran, shell } = world()
    await settle()
    shell.notice('Saved')
    await settle()
    fake.tap()
    await settle()
    expect(front()).toBe('')
    expect(ran).toEqual([])
    shell.notice('Saved')
    await settle()
    fake.down()
    await settle()
    expect(front()).toBe('')
    expect(cursor()).toBe(names[0])
    fake.tap()
    await settle()
    expect(ran).toEqual([`open ${names[0]}`])
  })

  it('E15: runs nothing on a tap while the glasses still show a notice they have not taken away yet', async () => {
    const { fake, front, ran, shell } = world()
    await settle()
    shell.notice('Saved')
    await settle()
    fake.refuse('update', 100)
    await settle(3_000)
    expect(front()).toBe('Saved')
    fake.tap()
    await settle()
    expect(ran).toEqual([])
    fake.refuse('update', 0)
    await settle(10_000)
    expect(front()).toBe('')
    fake.tap()
    await settle()
    expect(ran).toEqual([`open ${names[0]}`])
  })

  it('E15: runs nothing on a tap under a notice the glasses took only part of, also when an older draw was answered meanwhile', async () => {
    const { fake, front, ran, shell } = world()
    await settle()
    const send = fake.bridge.textContainerUpgrade.bind(fake.bridge)
    let answer: (() => void) | undefined
    let refusing = false
    fake.bridge.textContainerUpgrade = async upgrade => {
      if (!answer) await new Promise<void>(done => (answer = done))
      if (refusing) return false
      refusing = String(upgrade.content).includes('Saved')
      return send(upgrade)
    }
    fake.down()
    await settle(0)
    shell.notice('Saved')
    answer!()
    await settle(3_500)
    expect(front()).toBe('Saved')
    fake.tap()
    await settle()
    expect(ran).toEqual([])
    refusing = false
    await settle(10_000)
    expect(front()).toBe('')
    fake.tap()
    await settle()
    expect(ran).toEqual([`open ${names[1]}`])
  })

  it('E15: runs nothing on a second tap while the notice is still on its way to the glasses, which have not answered yet', async () => {
    const { fake, front, ran, shell } = world()
    await settle()
    const send = fake.bridge.textContainerUpgrade.bind(fake.bridge)
    let answer: (() => void) | undefined
    fake.bridge.textContainerUpgrade = async upgrade => {
      const accepted = await send(upgrade)
      if (!answer) await new Promise<void>(done => (answer = done))
      return accepted
    }
    shell.notice('Saved')
    await settle(0)
    expect(front()).toBe('Saved')
    fake.tap()
    fake.tap()
    await settle(0)
    expect(ran).toEqual([])
    answer!()
    await settle()
    expect(front()).toBe('')
    fake.tap()
    await settle()
    expect(ran).toEqual([`open ${names[0]}`])
  })

  it('takes taps again after a notice the glasses refused: what they may have shown of it is written over', async () => {
    const { fake, front, ran, shell } = world()
    await settle()
    fake.refuse('update', 1)
    shell.notice('Saved')
    await settle(0)
    fake.tap()
    await settle(1_000)
    expect(front()).toBe('')
    expect(ran).toEqual([])
    fake.tap()
    await settle()
    expect(ran).toEqual([`open ${names[0]}`])
  })

  it('E15: runs nothing on a tap after the card of a notice is gone but before the rows it cut are back', async () => {
    const { fake, front, ran, shell } = world()
    await settle()
    shell.notice('Saved')
    await settle()
    const send = fake.bridge.textContainerUpgrade.bind(fake.bridge)
    let cardOnly = true
    fake.bridge.textContainerUpgrade = async upgrade => (cardOnly && upgrade.containerID !== 1 ? false : send(upgrade))
    fake.tap()
    await settle()
    expect(front()).toBe('')
    fake.tap()
    await settle()
    expect(ran).toEqual([])
    cardOnly = false
    await settle(10_000)
    fake.tap()
    await settle()
    expect(ran).toEqual([`open ${names[0]}`])
  })

  it('E15: takes no tap for a yes to a question the glasses do not show yet: an older notice is still there', async () => {
    const sent: string[] = []
    const { fake, front, shell } = world({
      home: () => ({
        id: 'home',
        actions: () => [action({ id: 'send', say: 'Send', risk: 'confirm', run: () => void sent.push('sent') })],
        view: () => text({ title: 'Home', body: 'Hello' }),
      }),
    })
    await settle()
    shell.notice('Saved')
    await settle()
    fake.refuse('update', 100)
    fake.pick('Send')
    await settle()
    expect(front()).toBe('Saved')
    fake.tap()
    await settle()
    expect(sent).toEqual([])
    fake.refuse('update', 0)
    await settle(10_000)
    expect(front()).toContain('Send?')
    fake.tap()
    await settle()
    expect(sent).toEqual(['sent'])
  })

  it('still goes up at a double tap, and still runs a pick from the menu, while a notice shows: neither chooses from what it covers', async () => {
    const { fake, front, ran, shell, router } = world()
    await settle()
    fake.tap()
    await settle()
    expect(router.depth).toBe(2)
    shell.notice('Saved')
    await settle()
    fake.double()
    await settle()
    expect(front()).toBe('')
    expect(router.depth).toBe(1)
    shell.notice('Saved')
    await settle()
    fake.pick('Refresh')
    await settle()
    expect(ran).toEqual([`open ${names[0]}`, 'refresh'])
  })

  it('says a target is gone when it left before the tap landed', async () => {
    const { fake, front, people, ran } = world()
    await settle()
    people.length = 0
    fake.tap()
    await settle()
    expect(ran).toEqual([])
    expect(front()).toBe('That is gone')
  })

  it('says it did not work when the action throws, and reports the error', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { fake, front } = world({
      home: () => ({
        id: 'home',
        actions: () => [
          action({
            id: 'send',
            say: 'Send',
            risk: 'safe',
            run: () => {
              throw new Error('offline')
            },
          }),
        ],
        view: () => text({ body: 'Hello' }),
      }),
    })
    await settle()
    fake.pick('Send')
    await settle()
    expect(front()).toBe('That did not work')
    expect(error).toHaveBeenCalledOnce()
  })
})

describe('an action that asks first', () => {
  const home = ({ ran, people }: Parts) => ({
    id: 'home',
    actions: () => [
      action({
        id: 'delete',
        say: 'Delete',
        risk: 'confirm',
        targets: () => people.map(name => ({ id: name.toLowerCase(), say: name, value: name })),
        run: name => void ran.push(`delete ${name}`),
      }),
    ],
    view: () => text({ title: 'Home', body: 'Hello' }),
  })
  const asked = async () => {
    const made = world({ home })
    await settle()
    made.fake.pick('Delete')
    await settle()
    made.fake.down()
    await settle()
    made.fake.tap()
    await settle()
    return made
  }

  it('drops the question when the router is closed, so a tap after that confirms nothing', async () => {
    const { fake, front, ran, router } = await asked()
    expect(front()).toBe('Delete: Ben?\nTap to confirm')
    router.close()
    fake.tap()
    await settle()
    expect(ran).toEqual([])
  })

  it('asks nothing for an action that replaced its own screen as it was asked whether it may run', async () => {
    const ran: string[] = []
    const { fake, front, router } = world()
    let moved = false
    const risky = action({
      id: 'risky',
      say: 'Risky',
      risk: 'confirm',
      blocked: () => {
        if (!moved) {
          moved = true
          router.replace({ id: 'other', view: () => text({ body: 'Other' }) })
        }
        return null
      },
      run: () => void ran.push('risky'),
    })
    router.open({ id: 'card', actions: () => [risky], view: () => text({ body: 'Card' }) })
    await settle()
    fake.pick('Risky')
    await settle()
    expect(front()).toBe('')
    fake.tap()
    await settle()
    expect(ran).toEqual([])
  })

  it('takes the question off the glasses when the router is closed', async () => {
    const { fake, front, router } = await asked()
    expect(front()).toBe('Delete: Ben?\nTap to confirm')
    router.close()
    await settle()
    expect(front()).toBe('')
    expect(fake.lines()).toContain('Hello')
  })

  it('asks nothing for an action that closed the router as it was asked whether it may run', async () => {
    const ran: string[] = []
    const { fake, front, router } = world()
    let closed = false
    const risky = action({
      id: 'risky',
      say: 'Risky',
      risk: 'confirm',
      blocked: () => {
        if (!closed) {
          closed = true
          router.close()
        }
        return null
      },
      run: () => void ran.push('risky'),
    })
    router.open({ id: 'card', actions: () => [risky], view: () => text({ body: 'Card' }) })
    await settle()
    fake.pick('Risky')
    await settle()
    expect(front()).toBe('')
    fake.tap()
    await settle()
    expect(ran).toEqual([])
  })

  it('asks over the page, naming the action and its target, and runs on a tap', async () => {
    const { fake, front, ran } = await asked()
    expect(front()).toBe('Delete: Ben?\nTap to confirm')
    expect(ran).toEqual([])
    fake.tap()
    await settle()
    expect(ran).toEqual(['delete Ben'])
    expect(front()).toBe('')
  })

  it('does not run on anything but a tap', async () => {
    for (const other of ['double', 'up', 'down'] as const) {
      const { fake, front, ran, router } = await asked()
      fake[other]()
      await settle()
      expect(ran).toEqual([])
      expect(front()).toBe('')
      expect(router.depth).toBe(1)
    }
  })

  it('keeps asking through what Even reports around its menu', async () => {
    const { fake, front } = await asked()
    fake.foreground()
    fake.background()
    await settle(10_000)
    expect(front()).toBe('Delete: Ben?\nTap to confirm')
  })

  it('is called off by a hold, which starts a voice command', async () => {
    const { fake, front, ran } = await asked()
    fake.hold()
    await settle(50)
    expect(front()).toBe('Voice is not set up')
    fake.tap()
    await settle()
    expect(ran).toEqual([])
  })
})

describe('a hold', () => {
  const hearing = (...lines: string[]) => {
    const asked: number[] = []
    const voice: VoiceOptions = {
      transcribe: async audio => {
        asked.push(audio.seconds)
        return lines.shift() ?? ''
      },
    }
    return { voice, asked }
  }
  const say = async (fake: ReturnType<typeof fakeBridge>, ms = 800, loudness = 8_000) => {
    fake.hold()
    await settle(50)
    fake.sound(tone(ms / 2, loudness))
    fake.sound(tone(ms / 2, loudness))
    fake.release()
    await settle(50)
  }

  it('says voice is not set up when the app gave no transcriber', async () => {
    const { fake, front } = world()
    await settle()
    fake.hold()
    await settle(50)
    expect(front()).toBe('Voice is not set up')
    expect(fake.mic).toBeNull()
  })

  it('opens the microphone and says it is listening, then closes it at the release', async () => {
    const { fake, front } = world({ voice: hearing('refresh').voice })
    await settle()
    fake.hold()
    await settle(50)
    expect(fake.mic).toBe('glasses')
    expect(front()).toBe('Listening ▁▁▁▁▁▁▁▁')
    fake.sound(tone(800))
    fake.release()
    await settle(50)
    expect(fake.mic).toBeNull()
  })

  it('sends what was recorded to the transcriber, shows the words, and runs what they ask for', async () => {
    const { voice, asked } = hearing('open ben')
    const { fake, front, ran, router } = world({ voice })
    await settle()
    await say(fake)
    expect(asked).toEqual([0.8])
    expect(ran).toEqual(['open Ben'])
    expect(router.current.id).toBe('person')
    expect(front()).toBe('"open ben"')
    await settle(2_000)
    expect(front()).toBe('')
  })

  it('sends nothing to the transcriber when the screen was shown anew during the hold, also as the very same screen', async () => {
    const { voice, asked } = hearing('open ben')
    const { fake, router } = world({ voice })
    const card = { id: 'card', view: () => text({ body: 'Card' }) }
    router.open(card)
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(400))
    router.replace(card)
    fake.sound(tone(400))
    fake.release()
    await settle(50)
    expect(asked).toEqual([])
  })

  it('sends nothing to the transcriber when the router was closed during the hold', async () => {
    const { voice, asked } = hearing('open ben')
    const { fake, router } = world({ voice })
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(400))
    router.close()
    fake.sound(tone(400))
    fake.release()
    await settle(50)
    expect(asked).toEqual([])
  })

  it('asks no further agent about a turn once the screen it was said on has been shown anew', async () => {
    const heard: string[] = []
    let answer: (verdict: { kind: 'notMine' }) => void = () => {}
    const { voice } = hearing('remember this')
    voice.agents = [
      () => new Promise(done => (answer = done)),
      said => {
        heard.push(said.screen ?? '')
        return { kind: 'notMine' }
      },
    ]
    const { fake, router } = world({ voice })
    let marker = 'first showing'
    const card = { id: 'card', context: () => marker, view: () => text({ body: 'Card' }) }
    router.open(card)
    await settle()
    await say(fake)
    marker = 'second showing'
    router.replace(card)
    answer({ kind: 'notMine' })
    await settle()
    expect(heard).toEqual([])
  })

  it('ends a hold when the screen it began on is replaced, though the screen below stays', async () => {
    const { voice, asked } = hearing('open ben')
    const { fake, router, shell } = world({ voice })
    router.open({ id: 'card', view: () => text({ body: 'Card' }) })
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(400))
    expect(shell.busy).toBe(true)
    router.replace({ id: 'other', view: () => text({ body: 'Other' }) })
    expect(shell.busy).toBe(false)
    fake.release()
    await settle(50)
    expect(asked).toEqual([])
  })

  it('opens no microphone for a hold once the router is closed', async () => {
    const { voice } = hearing('open ben')
    const { fake, router } = world({ voice })
    await settle()
    router.close()
    fake.hold()
    await settle(500)
    expect(fake.mic).toBeNull()
  })

  it('asks no agent about a turn when the screen moved on as the app was asked for its context', async () => {
    const heard: string[] = []
    const { voice } = hearing('remember this')
    voice.model = {
      choose: async question => {
        heard.push(question.screen ?? '')
        return matchWords.choose(question)
      },
    }
    const { fake, router } = world({ voice })
    let moved = false
    const card: Screen = {
      id: 'card',
      context: () => {
        if (!moved) {
          moved = true
          router.replace({ id: 'other', view: () => text({ body: 'Other' }) })
        }
        return 'Previous context'
      },
      view: () => text({ body: 'Card' }),
    }
    router.open(card)
    await settle()
    await say(fake)
    await settle()
    expect(heard).toEqual([])
  })

  it('ends the wait for a turn with the turn, when the screen it was said on is replaced', async () => {
    const { fake, life, router } = world({ voice: { transcribe: () => new Promise<string>(() => {}), timeoutMs: 77_000 } })
    router.open({ id: 'card', view: () => text({ body: 'Card' }) })
    await settle()
    await say(fake)
    const waiting = vi.getTimerCount()
    router.replace({ id: 'other', view: () => text({ body: 'Other' }) })
    expect(vi.getTimerCount()).toBeLessThan(waiting)
    life.end()
  })

  it('asks the model nothing when the screen moved on as the app was asked for the rows of an action', async () => {
    const asked: string[] = []
    const { voice } = hearing('open ben')
    voice.model = {
      choose: async question => {
        asked.push(question.screen ?? 'asked')
        return matchWords.choose(question)
      },
    }
    const { fake, router } = world({ voice })
    let moved = false
    const rows = action({
      id: 'rows',
      say: 'Rows',
      risk: 'safe',
      targets: () => {
        if (!moved) {
          moved = true
          router.open({ id: 'child', view: () => text({ body: 'Child' }) })
        }
        return [{ id: 'a', say: 'Row', value: 'a' }]
      },
      run: () => {},
    })
    router.open({ id: 'card', actions: () => [rows], view: () => text({ body: 'Card' }) })
    await settle()
    moved = false
    await say(fake)
    await settle()
    expect(asked).toEqual([])
  })

  it('keeps a notice that a screen gives as it leaves, after a turn said on that screen is over', async () => {
    const { voice } = hearing('go back')
    const { fake, front, router, shell } = world({ voice })
    router.open({ id: 'child', enter: life => void life.own(() => shell.notice('Saved')), view: () => text({ body: 'Child' }) })
    await settle()
    await say(fake)
    await settle(100)
    expect(router.current.id).toBe('people')
    expect(front()).toBe('Saved')
  })

  it('puts up no question, and hands the words to no agent, when the screen moved on as the app was asked what to offer instead', async () => {
    const heard: string[] = []
    const ran: string[] = []
    const { voice } = hearing('erase')
    voice.agents = [said => (heard.push(said.words), { kind: 'notMine' })]
    let moved = false
    const { fake, front, router } = world({ voice })
    Object.defineProperty(voice, 'instead', {
      get: () => {
        if (!moved) {
          moved = true
          router.open({ id: 'child', view: () => text({ body: 'Child' }) })
        }
        return 'Keep as a note'
      },
    })
    const erase = action({ id: 'erase', say: 'Erase', risk: 'confirm', run: () => void ran.push('erase') })
    router.open({ id: 'card', actions: () => [erase], view: () => text({ body: 'Card' }) })
    await settle()
    moved = false
    await say(fake)
    await settle()
    expect(front()).not.toContain('Tap to confirm')
    fake.up()
    fake.tap()
    await settle()
    expect([ran, heard]).toEqual([[], []])
  })

  it('puts up no question when a screen was opened and left as the app was asked what to offer instead', async () => {
    const ran: string[] = []
    const { voice } = hearing('erase')
    voice.agents = [() => ({ kind: 'notMine' })]
    let armed = false
    const { fake, front, router } = world({ voice })
    Object.defineProperty(voice, 'instead', {
      get: () => {
        if (armed) {
          armed = false
          router.open({ id: 'child', view: () => text({ body: 'Child' }) })
          router.back()
        }
        return 'Keep as a note'
      },
    })
    const erase = action({ id: 'erase', say: 'Erase', risk: 'confirm', run: () => void ran.push('erase') })
    router.open({ id: 'card', actions: () => [erase], view: () => text({ body: 'Card' }) })
    await settle()
    armed = true
    await say(fake)
    await settle()
    expect([front(), router.current.id]).toEqual(['"erase"', 'card'])
    fake.tap()
    await settle()
    expect(ran).toEqual([])
  })

  it('opens no list of candidates when a screen was opened and left as the app was asked what to offer instead', async () => {
    const { voice } = hearing('open that')
    voice.agents = [() => ({ kind: 'notMine' })]
    voice.model = { choose: async ({ options }) => Object.fromEntries(options.slice(0, 2).map(option => [option.id, 0.5])) }
    let armed = true
    const { fake, router } = world({ voice })
    Object.defineProperty(voice, 'instead', {
      get: () => {
        if (armed) {
          armed = false
          router.open({ id: 'child', view: () => text({ body: 'Child' }) })
          router.back()
        }
        return 'Keep as a note'
      },
    })
    await settle()
    await say(fake)
    await settle()
    expect([router.current.id, fake.lines().includes('Which one?')]).toEqual(['people', false])
  })

  it('opens no list of candidates, and hands the words to no agent, when the screen moved on as the app was asked what to offer instead', async () => {
    const heard: string[] = []
    const { voice } = hearing('open that')
    voice.agents = [said => (heard.push(said.words), { kind: 'notMine' })]
    voice.model = { choose: async ({ options }) => Object.fromEntries(options.slice(0, 2).map(option => [option.id, 0.5])) }
    let moved = false
    const { fake, router } = world({ voice })
    Object.defineProperty(voice, 'instead', {
      get: () => {
        if (!moved) {
          moved = true
          router.open({ id: 'child', view: () => text({ body: 'Child' }) })
        }
        return 'Keep as a note'
      },
    })
    await settle()
    await say(fake)
    await settle()
    expect(router.current.id).toBe('child')
    expect(fake.lines()).not.toContain('Which one?')
    expect(heard).toEqual([])
  })

  it('keeps what is said in a hold from other listeners also once the router is closed, and records nothing of it', async () => {
    const { voice, asked } = hearing('open ben')
    const { fake, glasses, life, router } = world({ voice })
    await settle()
    const heard: number[] = []
    life.own(glasses.listen(sound => void heard.push(sound.pcm.length)))
    await settle()
    router.close()
    fake.hold()
    await settle(50)
    fake.sound(tone(400))
    expect(heard).toEqual([])
    fake.release()
    await settle(50)
    expect(asked).toEqual([])
    fake.sound(tone(100))
    expect(heard).toHaveLength(1)
  })

  it('sends nothing to the transcriber when another screen was opened and left during the hold', async () => {
    const { voice, asked } = hearing('open ben')
    const { fake, router } = world({ voice })
    await settle()
    fake.hold()
    await settle(50)
    router.open({ id: 'child', view: () => text({ body: 'Child' }) })
    fake.sound(tone(400))
    fake.sound(tone(400))
    router.back()
    fake.release()
    await settle(50)
    expect(asked).toEqual([])
  })

  it('sends nothing to the transcriber when the screen was replaced as the app was asked how long a turn may take', async () => {
    const { voice, asked } = hearing('open ben')
    const { fake, router } = world({ voice })
    router.open({ id: 'card', view: () => text({ body: 'Card' }) })
    await settle()
    let moved = false
    Object.defineProperty(voice, 'timeoutMs', {
      get: () => {
        if (!moved) {
          moved = true
          router.replace({ id: 'other', view: () => text({ body: 'Other' }) })
        }
        return 5_000
      },
    })
    await say(fake)
    await settle()
    expect(asked).toEqual([])
  })

  it('is no longer busy, and shows nothing over the next screen, when what a turn left behind throws as it is called off', async () => {
    const { fake, front, life, router, shell } = world({
      voice: {
        transcribe: (_audio, turn) => {
          turn?.own(() => {
            throw new Error('cleanup failed')
          })
          return new Promise<string>(() => {})
        },
      },
    })
    router.open({ id: 'card', view: () => text({ body: 'Card' }) })
    await settle()
    await say(fake)
    expect(shell.busy).toBe(true)
    const reported = vi.fn()
    vi.stubGlobal('reportError', reported)
    expect(() => router.replace({ id: 'other', view: () => text({ body: 'Other' }) })).not.toThrow()
    expect(reported.mock.calls.map(([error]) => String(error))).toEqual([TURN_END])
    await settle()
    expect(shell.busy).toBe(false)
    expect(front()).toBe('')
    life.end()
  })

  it('ends a hold when the screen changes, also when a listener the app set on the router before it throws', async () => {
    const { voice, asked } = hearing('open ben')
    const life = new Lifetime()
    const fake = fakeBridge()
    const router = new Router({ home: { id: 'home', view: () => text({ body: 'Home' }) } })
    router.onChange(current => {
      if (current.id === 'child') throw new Error('the listener of the app failed')
    })
    new Shell(life, new Glasses(life, fake.bridge), router, { voice })
    await settle()
    fake.hold()
    await settle(50)
    expect(() => router.open({ id: 'child', view: () => text({ body: 'Child' }) })).toThrow()
    fake.sound(tone(400))
    fake.sound(tone(400))
    router.back()
    fake.release()
    await settle(50)
    expect(asked).toEqual([])
    life.end()
  })

  it('ends a hold when the screen changes, also when a listener the app set before it goes straight back', async () => {
    const { voice, asked } = hearing('open ben')
    const life = new Lifetime()
    const fake = fakeBridge()
    const router: Router = new Router({ home: { id: 'home', view: () => text({ body: 'Home' }) } })
    router.onChange(current => void (current.id === 'child' && router.back()))
    const shell = new Shell(life, new Glasses(life, fake.bridge), router, { voice })
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(400))
    router.open({ id: 'child', view: () => text({ body: 'Child' }) })
    expect(shell.busy).toBe(false)
    fake.sound(tone(400))
    fake.release()
    await settle(50)
    expect(asked).toEqual([])
    life.end()
  })

  it('starts no second recording for a press whose hold a change of screen ended, until the touchpad is let go', async () => {
    const { voice, asked } = hearing('refresh', 'refresh')
    const { fake, router } = world({ voice })
    await settle()
    fake.hold()
    await settle(50)
    router.open({ id: 'child', view: () => text({ body: 'Child' }) })
    fake.hold()
    await settle(50)
    expect(fake.mic).toBeNull()
    fake.sound(tone(400))
    fake.sound(tone(400))
    fake.release()
    await settle(50)
    expect(asked).toEqual([])
    await say(fake)
    expect(asked).toHaveLength(1)
  })

  it('takes a press again after a hold was ended by leaving the app, though no release came', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake } = world({ voice })
    await settle()
    fake.hold()
    await settle(50)
    fake.background()
    fake.foreground()
    await say(fake)
    expect(asked).toHaveLength(1)
  })

  it('takes a press again after a hold that a change of screen ended, once the wearer left the app and came back', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, router } = world({ voice })
    await settle()
    fake.hold()
    await settle(50)
    router.open({ id: 'child', view: () => text({ body: 'Child' }) })
    fake.background()
    fake.foreground()
    await say(fake)
    expect(asked).toHaveLength(1)
  })

  it("keeps recording through a phone's notification, and hears all of it at the release", async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, front, ran } = world({ voice })
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(400))
    fake.foreground()
    fake.sound(tone(400))
    fake.background()
    await settle(50)
    expect(fake.mic).not.toBeNull()
    expect(front()).toMatch(/^Listening/)
    fake.sound(tone(400))
    fake.release()
    await settle()
    expect(asked).toHaveLength(1)
    expect(asked[0]).toBeCloseTo(1.2)
    expect(ran).toEqual(['refresh'])
  })

  it('drops a hold a notification covered when the next touch is not its release, whose release the glasses never sent', async () => {
    for (const touch of ['tap', 'double', 'up', 'down'] as const) {
      const { voice, asked } = hearing('refresh')
      const { fake, front, ran, life } = world({ voice })
      await settle()
      fake.hold()
      await settle(50)
      fake.sound(tone(800))
      fake.foreground()
      fake.background()
      fake[touch]()
      await settle(50)
      expect(fake.mic).toBeNull()
      expect(front()).toBe('')
      fake.release()
      await settle()
      expect(asked).toEqual([])
      expect(ran).toEqual([])
      expect(fake.exits).toEqual([])
      life.end()
    }
  })

  it('drops a hold a notification covered when a press comes in place of its release, and records that press anew', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake } = world({ voice })
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(1_200))
    fake.foreground()
    fake.background()
    await say(fake)
    expect(asked).toHaveLength(1)
    expect(asked[0]).toBeCloseTo(0.8)
  })

  it('drops a hold a notification covered when it reaches its longest length, and takes the next press', async () => {
    const { voice, asked } = hearing('refresh')
    voice.maxHoldMs = 2_000
    const { fake, front } = world({ voice })
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(800))
    fake.foreground()
    fake.background()
    await settle(2_000)
    expect(fake.mic).toBeNull()
    expect(front()).toBe('')
    expect(asked).toEqual([])
    await say(fake)
    expect(asked).toHaveLength(1)
  })

  it('takes the next press at once after a notification under which a hold that a change of screen ended was let go', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, router } = world({ voice })
    await settle()
    fake.hold()
    await settle(50)
    router.open({ id: 'child', view: () => text({ body: 'Child' }) })
    fake.foreground()
    fake.background()
    await say(fake)
    expect(asked).toHaveLength(1)
  })

  it('drops a hold begun under a notification at the next touch that is not its release, as one the notification came over', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake } = world({ voice })
    await settle()
    fake.foreground()
    fake.hold()
    await settle(50)
    fake.sound(tone(800))
    fake.background()
    fake.tap()
    await settle()
    expect(fake.mic).toBeNull()
    fake.release()
    await settle()
    expect(asked).toEqual([])
  })

  it('drops a hold a notification covered at the release of another touchpad, and sends nothing at its own', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, ran } = world({ voice })
    await settle()
    fake.hold('right')
    await settle(50)
    fake.sound(tone(800))
    fake.foreground()
    fake.background()
    fake.release('ring')
    await settle(50)
    expect(fake.mic).toBeNull()
    fake.sound(tone(400))
    fake.release('right')
    await settle()
    expect(asked).toEqual([])
    expect(ran).toEqual([])
  })

  it('keeps the listeners from hearing until the release when a hold a notification covered reaches its longest length', async () => {
    const { voice, asked } = hearing('refresh')
    voice.maxHoldMs = 2_000
    const { fake, glasses, life, front } = world({ voice })
    const heard: number[] = []
    life.own(glasses.listen(sound => void heard.push(sound.pcm.length)))
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(400))
    fake.foreground()
    fake.background()
    await settle(2_000)
    expect(front()).toBe('')
    fake.sound(tone(200))
    expect(heard).toEqual([])
    fake.release()
    await settle()
    fake.sound(tone(200))
    expect(heard).toEqual([tone(200).length])
    expect(asked).toEqual([])
  })

  it('keeps the microphone open from a hold a notification covered to the press that replaces it', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake } = world({ voice })
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(800))
    fake.foreground()
    fake.background()
    fake.calls.length = 0
    await say(fake)
    expect(fake.calls.filter(call => call.startsWith('mic'))).toEqual(['mic open', 'mic close'])
    expect(asked).toHaveLength(1)
    expect(asked[0]).toBeCloseTo(0.8)
  })

  it('takes a second hold event of the touchpad of a covered hold as a new press, since the glasses send one for each press', async () => {
    const { voice, asked } = hearing('refresh')
    const onListen = vi.fn()
    voice.onListen = onListen
    const { fake } = world({ voice })
    await settle()
    fake.hold('right')
    await settle(50)
    fake.sound(tone(800))
    fake.foreground()
    fake.hold('right')
    await settle(50)
    fake.sound(tone(600))
    fake.background()
    fake.release('right')
    await settle()
    expect(onListen).toHaveBeenCalledTimes(2)
    expect(asked).toHaveLength(1)
    expect(asked[0]).toBeCloseTo(0.6)
  })

  it('takes the next press after a hold a notification covered was ended by a change of screen once it cleared', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, router } = world({ voice })
    await settle()
    fake.hold()
    await settle(50)
    fake.foreground()
    fake.background()
    router.open({ id: 'child', view: () => text({ body: 'Child' }) })
    await settle()
    await say(fake)
    expect(asked).toHaveLength(1)
  })

  it('keeps the listeners from hearing while either touchpad may be down, when a covered hold of one is dropped', async () => {
    const { voice } = hearing('refresh')
    voice.maxHoldMs = 2_000
    const { fake, glasses, life } = world({ voice })
    const heard: number[] = []
    life.own(glasses.listen(sound => void heard.push(sound.pcm.length)))
    await settle()
    fake.hold('right')
    fake.hold('left')
    await settle(50)
    fake.foreground()
    fake.background()
    fake.tap()
    await settle(50)
    fake.release('left')
    await settle(50)
    fake.sound(tone(200))
    expect(heard).toEqual([])
    fake.release('right')
    await settle(50)
    fake.sound(tone(200))
    expect(heard).toEqual([tone(200).length])
  })

  it('keeps the listeners from hearing while the touchpad of a covered hold may be down, when a press of another drops it', async () => {
    const { voice } = hearing('refresh')
    const { fake, glasses, life } = world({ voice })
    const heard: number[] = []
    life.own(glasses.listen(sound => void heard.push(sound.pcm.length)))
    await settle()
    fake.hold('right')
    await settle(50)
    fake.sound(tone(400))
    fake.foreground()
    fake.background()
    fake.hold('left')
    await settle(50)
    fake.release('left')
    await settle()
    fake.sound(tone(200))
    expect(heard).toEqual([])
    fake.release('right')
    await settle(50)
    fake.sound(tone(200))
    expect(heard).toEqual([tone(200).length])
  })

  it('sends nothing of a covered hold at a release that does not name its touchpad as the press did', async () => {
    for (const [pressed, released] of [
      ['unknown', 'ring'],
      ['right', 'unknown'],
    ] as const) {
      const { voice, asked } = hearing('refresh')
      const { fake, life } = world({ voice })
      await settle()
      fake.hold(pressed)
      await settle(50)
      fake.sound(tone(800))
      fake.foreground()
      fake.background()
      fake.release(released)
      await settle()
      expect(asked).toEqual([])
      life.end()
    }
  })

  it('asks for the microphone again at a press that replaces a covered hold, so it hears after the phone suspended the app', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, front } = world({ voice })
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(400))
    fake.foreground()
    fake.mic = null
    fake.background()
    fake.hold()
    await settle(50)
    expect(fake.mic).toBe('glasses')
    expect(front()).toMatch(/^Listening/)
    fake.sound(tone(800))
    fake.release()
    await settle()
    expect(asked).toHaveLength(1)
    expect(asked[0]).toBeCloseTo(0.8)
  })

  it('lets the listeners hear again when a notification goes away after a change of screen ended the hold under it', async () => {
    const { voice } = hearing('refresh')
    const { fake, glasses, life, router } = world({ voice })
    const heard: number[] = []
    life.own(glasses.listen(sound => void heard.push(sound.pcm.length)))
    await settle()
    fake.hold()
    await settle(50)
    fake.foreground()
    router.open({ id: 'child', view: () => text({ body: 'Child' }) })
    await settle()
    fake.background()
    await settle(50)
    fake.sound(tone(200))
    expect(heard).toEqual([tone(200).length])
    fake.double()
    await settle()
    expect(router.depth).toBe(1)
  })

  it('records a hold begun after the wearer left the app and came back as any other, to its longest length', async () => {
    const { voice, asked } = hearing('refresh')
    voice.maxHoldMs = 2_000
    const { fake } = world({ voice })
    await settle()
    fake.background()
    fake.foreground()
    fake.hold()
    await settle(50)
    fake.sound(tone(800))
    await settle(2_000)
    expect(asked).toHaveLength(1)
  })

  it('keeps track of each touchpad a notification may have kept the release of, through a second notification', async () => {
    const { voice, asked } = hearing('refresh', 'refresh')
    const { fake } = world({ voice })
    await settle()
    fake.hold('right')
    await settle(50)
    fake.foreground()
    fake.background()
    fake.hold('left')
    await settle(50)
    fake.foreground()
    fake.background()
    fake.sound(tone(800))
    fake.release('left')
    await settle()
    expect(asked).toHaveLength(1)
    fake.hold('right')
    await settle(50)
    fake.sound(tone(600))
    fake.release('right')
    await settle()
    expect(asked).toHaveLength(2)
    expect(asked[1]).toBeCloseTo(0.6)
  })

  it('starts the press of another touchpad under a notification, and records a fresh press of the first once it is gone', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake } = world({ voice })
    await settle()
    fake.hold('right')
    await settle(50)
    fake.foreground()
    fake.hold('left')
    await settle(50)
    fake.background()
    fake.hold('right')
    await settle(50)
    fake.sound(tone(600))
    fake.release('right')
    await settle()
    expect(asked).toHaveLength(1)
    expect(asked[0]).toBeCloseTo(0.6)
  })

  it('asks for the microphone again when a notification goes away during a hold, so it hears after the phone suspended the app', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake } = world({ voice })
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(400))
    fake.foreground()
    fake.mic = null
    fake.background()
    await settle(50)
    expect(fake.mic).toBe('glasses')
    fake.sound(tone(400))
    fake.release()
    await settle()
    expect(asked).toHaveLength(1)
    expect(asked[0]).toBeCloseTo(0.8)
  })

  it('keeps the listeners from hearing at a release that does not name the touchpad of a covered hold, until the next cover goes', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, glasses, life } = world({ voice })
    const heard: number[] = []
    life.own(glasses.listen(sound => void heard.push(sound.pcm.length)))
    await settle()
    fake.hold('right')
    await settle(50)
    fake.sound(tone(800))
    fake.foreground()
    fake.background()
    for (const source of ['ring', 'unknown'] as const) {
      fake.release(source)
      await settle()
      fake.sound(tone(200))
      expect([asked, heard]).toEqual([[], []])
    }
    fake.foreground()
    fake.background()
    await settle()
    fake.sound(tone(200))
    expect([asked, heard]).toEqual([[], [tone(200).length]])
  })

  it('takes a tap after a covered hold as no sign that its touchpad was let go, since a tap does not say where it was made', async () => {
    const { voice } = hearing('refresh')
    const { fake, glasses, life } = world({ voice })
    const heard: number[] = []
    life.own(glasses.listen(sound => void heard.push(sound.pcm.length)))
    await settle()
    fake.hold('left')
    await settle(50)
    fake.foreground()
    fake.background()
    fake.tap()
    await settle(50)
    fake.sound(tone(200))
    expect(heard).toEqual([])
    fake.release('left')
    await settle(50)
    fake.sound(tone(200))
    expect(heard).toEqual([tone(200).length])
  })

  it('opens the microphone for a press that replaces a covered hold whose own open was refused', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, front } = world({ voice })
    await settle()
    fake.refuse('mic', 1)
    fake.hold()
    fake.foreground()
    fake.background()
    fake.hold()
    await settle(2_000)
    expect(fake.mic).toBe('glasses')
    expect(front()).toMatch(/^Listening/)
    fake.sound(tone(800))
    fake.release()
    await settle()
    expect(asked).toHaveLength(1)
    expect(asked[0]).toBeCloseTo(0.8)
  })

  it('says the microphone did not open when it is refused for a hold after the phone suspended the app', async () => {
    const { voice } = hearing('refresh')
    const { fake, front } = world({ voice })
    await settle()
    fake.hold()
    await settle(50)
    fake.foreground()
    fake.mic = null
    fake.refuse('mic', 1)
    fake.background()
    await settle(50)
    expect(front()).toBe('The microphone did not open')
  })

  it('records a fresh press that names no touchpad after a covered hold that named none, and sends only it', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake } = world({ voice })
    await settle()
    fake.hold('unknown')
    await settle(50)
    fake.sound(tone(800))
    fake.foreground()
    fake.background()
    fake.hold('unknown')
    await settle(50)
    fake.sound(tone(600))
    fake.release('unknown')
    await settle()
    expect(asked).toHaveLength(1)
    expect(asked[0]).toBeCloseTo(0.6)
  })

  it('records a fresh press of a touchpad an earlier notification left in doubt, made under a second one, to its release', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake } = world({ voice })
    await settle()
    fake.hold('right')
    await settle(50)
    fake.foreground()
    fake.background()
    fake.hold('left')
    await settle(50)
    fake.sound(tone(800))
    fake.foreground()
    fake.hold('right')
    await settle(50)
    fake.background()
    fake.sound(tone(600))
    fake.release('right')
    await settle()
    expect(asked).toHaveLength(1)
    expect(asked[0]).toBeCloseTo(0.6)
  })

  it('sends nothing of a hold another press replaced under a notification, at its own late release', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake } = world({ voice })
    await settle()
    fake.hold('right')
    await settle(50)
    fake.foreground()
    fake.background()
    fake.hold('left')
    await settle(50)
    fake.sound(tone(800))
    fake.foreground()
    fake.hold('right')
    await settle(50)
    fake.background()
    fake.release('left')
    await settle()
    expect(asked).toEqual([])
  })

  it('E15: runs no touch on the screen while a notification covers it, and runs it once it is gone', async () => {
    const { voice } = hearing('refresh')
    const { fake, ran } = world({ voice })
    await settle()
    fake.foreground()
    for (const touch of ['tap', 'double', 'down'] as const) {
      fake[touch]()
      await settle()
    }
    expect(ran).toEqual([])
    fake.background()
    await settle()
    fake.tap()
    await settle()
    expect(ran).toEqual(['open Ana'])
  })

  it("runs a pick from Even's menu that drops a covered hold", async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, ran } = world({ voice })
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(800))
    fake.foreground()
    fake.background()
    fake.foreground()
    fake.pick('Refresh')
    fake.background()
    await settle()
    expect(ran).toEqual(['refresh'])
    expect(asked).toEqual([])
  })

  it('sends only what a fresh press under a second notification heard, not the hold the first one kept the release of', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake } = world({ voice })
    await settle()
    fake.hold('right')
    await settle(50)
    fake.sound(tone(800))
    fake.foreground()
    fake.background()
    fake.foreground()
    fake.hold('right')
    await settle(50)
    fake.sound(tone(600))
    fake.background()
    fake.release('right')
    await settle()
    expect(asked).toHaveLength(1)
    expect(asked[0]).toBeCloseTo(0.6)
  })

  it('takes a hold event under a notification as a new press, also after a change of screen ended the hold before it', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, router } = world({ voice })
    await settle()
    fake.hold()
    await settle(50)
    fake.foreground()
    router.open({ id: 'child', view: () => text({ body: 'Child' }) })
    await settle()
    fake.hold()
    await settle(50)
    expect(fake.mic).toBe('glasses')
    fake.sound(tone(800))
    fake.release()
    await settle()
    expect(asked).toHaveLength(1)
  })

  it('keeps the listeners from hearing until twice the longest hold after the cover reached a hold, though the press came earlier', async () => {
    const { voice } = hearing('refresh')
    voice.maxHoldMs = 2_000
    const { fake, glasses, life } = world({ voice })
    const heard: number[] = []
    life.own(glasses.listen(sound => void heard.push(sound.pcm.length)))
    await settle()
    fake.hold('right')
    await settle(1_000)
    fake.foreground()
    fake.background()
    await settle(3_100)
    fake.sound(tone(200))
    expect(heard).toEqual([])
    await settle(1_000)
    fake.sound(tone(200))
    expect(heard).toEqual([tone(200).length])
  })

  it('keeps the listeners from hearing while a newer press of no named touchpad is down, past the deadline of a covered older one', async () => {
    const { voice } = hearing('refresh')
    voice.maxHoldMs = 2_000
    const { fake, glasses, life } = world({ voice })
    const heard: number[] = []
    life.own(glasses.listen(sound => void heard.push(sound.pcm.length)))
    await settle()
    fake.hold('unknown')
    await settle(100)
    fake.foreground()
    fake.background()
    await settle(2_900)
    fake.hold('unknown')
    await settle(50)
    fake.double()
    await settle(1_150)
    fake.sound(tone(200))
    expect(heard).toEqual([])
    fake.release('unknown')
    await settle(50)
    fake.sound(tone(200))
    expect(heard).toEqual([tone(200).length])
  })

  it('sends nothing at a release that names no touchpad while another touchpad is in doubt, since it may be that one', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake } = world({ voice })
    await settle()
    fake.hold('right')
    await settle(50)
    fake.foreground()
    fake.background()
    fake.hold('unknown')
    await settle(50)
    fake.sound(tone(800))
    fake.release('unknown')
    await settle()
    expect(asked).toEqual([])
  })

  it('ends a hold whose press named no touchpad as the notification over it goes, as it did before, since no release could be told to be its own', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, glasses, life, front } = world({ voice })
    const heard: number[] = []
    life.own(glasses.listen(sound => void heard.push(sound.pcm.length)))
    await settle()
    fake.hold('unknown')
    await settle(50)
    fake.sound(tone(800))
    fake.foreground()
    fake.background()
    await settle()
    expect([fake.mic, front()]).toEqual(['glasses', ''])
    fake.sound(tone(200))
    fake.release('unknown')
    await settle()
    expect([asked, heard]).toEqual([[], [tone(200).length]])
  })

  it('lets a command finish whose recording ended before a release that names no touchpad came while another was in doubt', async () => {
    let answer = (_: string) => {}
    const { fake, ran } = world({ voice: { transcribe: () => new Promise<string>(done => (answer = done)) } })
    await settle()
    fake.hold('right')
    await settle(50)
    fake.foreground()
    fake.background()
    fake.hold('left')
    await settle(50)
    fake.sound(tone(600))
    fake.release('left')
    await settle(50)
    fake.release('unknown')
    await settle(50)
    answer('refresh')
    await settle()
    expect(ran).toEqual(['refresh'])
  })

  it('keeps a hold through a notification that was already up when the shell began', async () => {
    const { voice, asked } = hearing('refresh')
    const life = new Lifetime()
    const fake = fakeBridge()
    const glasses = new Glasses(life, fake.bridge)
    fake.foreground()
    new Shell(life, glasses, new Router({ home: { id: 'home', view: () => text({ body: 'Home' }) } }), { voice })
    await settle()
    fake.hold('right')
    await settle(50)
    fake.sound(tone(400))
    fake.background()
    fake.sound(tone(400))
    fake.release('right')
    await settle()
    expect(asked).toHaveLength(1)
    expect(asked[0]).toBeCloseTo(0.8)
    life.end()
  })

  it('starts no recording for a second hold event of a press made while another touchpad recorded, and records the next press of it', async () => {
    const { voice, asked } = hearing('refresh')
    const onListen = vi.fn()
    voice.onListen = onListen
    const { fake } = world({ voice })
    await settle()
    fake.hold('right')
    await settle(50)
    fake.hold('ring')
    fake.double()
    fake.hold('ring')
    await settle(50)
    fake.sound(tone(600))
    fake.release('ring')
    await settle()
    expect([onListen.mock.calls.length, asked]).toEqual([1, []])
    fake.release('right')
    await settle()
    fake.hold('ring')
    await settle(50)
    fake.sound(tone(600))
    fake.release('ring')
    await settle()
    expect(asked).toHaveLength(1)
  })

  it('goes on with a command being decided through a double tap under a notification, which may be the wearer dismissing it', async () => {
    let answer = (_: string) => {}
    const { fake, ran } = world({ voice: { transcribe: () => new Promise<string>(done => (answer = done)) } })
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(600))
    fake.release()
    await settle(50)
    fake.foreground()
    fake.double()
    fake.background()
    answer('refresh')
    await settle()
    expect(ran).toEqual(['refresh'])
  })

  it('records a fresh press of a touchpad in doubt made under the same notification, after another press replaced its hold', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake } = world({ voice })
    await settle()
    fake.hold('right')
    await settle(50)
    fake.sound(tone(800))
    fake.foreground()
    fake.hold('left')
    await settle(50)
    fake.hold('right')
    await settle(50)
    fake.sound(tone(600))
    fake.background()
    fake.release('right')
    await settle()
    expect(asked).toHaveLength(1)
    expect(asked[0]).toBeCloseTo(0.6)
  })

  it('records a fresh press of a touchpad that was down when a notification came, though its first press came while another recorded', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake } = world({ voice })
    await settle()
    fake.hold('right')
    await settle(50)
    fake.hold('ring')
    fake.foreground()
    fake.hold('ring')
    await settle(50)
    fake.sound(tone(600))
    fake.background()
    fake.release('ring')
    await settle()
    expect(asked).toHaveLength(1)
    expect(asked[0]).toBeCloseTo(0.6)
  })

  it('ends a hold when the wearer leaves the app a second time, after coming back', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake } = world({ voice })
    await settle()
    fake.background()
    fake.foreground()
    fake.hold()
    await settle(50)
    fake.sound(tone(800))
    fake.background()
    await settle(50)
    expect(fake.mic).toBeNull()
    fake.release()
    await settle()
    expect(asked).toEqual([])
  })

  it('takes a second press of a touchpad under the same notification as a new press, since its release may have been kept', async () => {
    const { voice, asked } = hearing('refresh')
    const onListen = vi.fn()
    voice.onListen = onListen
    const { fake } = world({ voice })
    await settle()
    fake.foreground()
    fake.hold('right')
    await settle(50)
    fake.sound(tone(800))
    fake.hold('right')
    await settle(50)
    fake.sound(tone(600))
    fake.background()
    fake.release('right')
    await settle()
    expect(onListen).toHaveBeenCalledTimes(2)
    expect(asked).toHaveLength(1)
    expect(asked[0]).toBeCloseTo(0.6)
  })

  it('keeps the retry delay of a listener whose open is refused after a hold that wanted the microphone has ended', async () => {
    const { voice } = hearing('refresh')
    const { fake, glasses, life } = world({ voice })
    await settle()
    const answer = fake.bridge.audioControl.bind(fake.bridge)
    let refuse = (_: boolean) => {}
    let once = true
    fake.bridge.audioControl = (on, source) => {
      if (on && once) {
        once = false
        fake.calls.push('mic open')
        return new Promise<boolean>(done => (refuse = done))
      }
      return answer(on, source)
    }
    life.own(glasses.listen(() => {}))
    fake.hold()
    fake.release()
    await settle(10)
    refuse(false)
    await settle(100)
    expect(fake.calls.filter(call => call === 'mic open')).toHaveLength(1)
    await settle(600)
    expect(fake.calls.filter(call => call === 'mic open')).toHaveLength(2)
  })

  it('records a second press of no named touchpad under the same notification, and drops it as the notification goes', async () => {
    const { voice, asked } = hearing('refresh')
    const onListen = vi.fn()
    voice.onListen = onListen
    const { fake, front } = world({ voice })
    await settle()
    fake.foreground()
    fake.hold('unknown')
    await settle(50)
    fake.hold('unknown')
    await settle(50)
    expect(onListen).toHaveBeenCalledTimes(2)
    expect(front()).toMatch(/^Listening/)
    fake.sound(tone(600))
    fake.background()
    fake.release('unknown')
    await settle()
    expect(asked).toEqual([])
  })

  it('keeps the retry delay of a listener when the microphone asked for again as a notification goes is refused, ending the hold', async () => {
    const { voice } = hearing('refresh')
    const { fake, glasses, life, front } = world({ voice })
    life.own(glasses.listen(() => {}))
    await settle()
    fake.hold('right')
    await settle(50)
    fake.foreground()
    fake.calls.length = 0
    fake.refuse('mic', 1)
    fake.background()
    await settle(100)
    expect(front()).toBe('The microphone did not open')
    expect(fake.calls.filter(call => call === 'mic open')).toHaveLength(1)
    fake.release('right')
    await settle(100)
    expect(fake.calls.filter(call => call === 'mic open')).toHaveLength(1)
    await settle(500)
    expect(fake.calls.filter(call => call === 'mic open')).toHaveLength(2)
  })

  it('keeps the listeners from hearing at a release of a touchpad not down, which drops a covered hold of no named touchpad', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, glasses, life } = world({ voice })
    const heard: number[] = []
    life.own(glasses.listen(sound => void heard.push(sound.pcm.length)))
    await settle()
    fake.foreground()
    fake.hold('unknown')
    await settle(50)
    fake.sound(tone(800))
    fake.release('ring')
    await settle()
    fake.sound(tone(200))
    expect([asked, heard]).toEqual([[], []])
    fake.background()
    await settle()
    fake.sound(tone(200))
    expect(heard).toEqual([tone(200).length])
  })

  it('keeps the listeners from hearing at a release of a touchpad not down under a notification, after a tap dropped the hold of no named touchpad', async () => {
    const { voice } = hearing('refresh')
    const { fake, glasses, life } = world({ voice })
    const heard: number[] = []
    life.own(glasses.listen(sound => void heard.push(sound.pcm.length)))
    await settle()
    fake.foreground()
    fake.hold('unknown')
    await settle(50)
    fake.tap()
    fake.release('ring')
    await settle()
    fake.sound(tone(200))
    expect(heard).toEqual([])
    fake.background()
    await settle()
    fake.sound(tone(200))
    expect(heard).toEqual([tone(200).length])
  })

  it('says the microphone is not open when its open is refused with no sound, after the hold that asked for it ended', async () => {
    const { voice } = hearing('refresh')
    const { fake, glasses } = world({ voice })
    await settle()
    fake.hold()
    await settle(50)
    fake.foreground()
    fake.mic = null
    let refuse = (_: boolean) => {}
    const asked: boolean[] = []
    fake.bridge.audioControl = on => (asked.push(on), on ? new Promise<boolean>(done => (refuse = done)) : new Promise<boolean>(() => {}))
    fake.background()
    fake.release()
    await settle(10)
    refuse(false)
    await settle(10)
    expect(glasses.micOpen).toBe(false)
    expect(asked).toEqual([true, false])
  })

  it('lets go of a touchpad that was down when a notification went only at a release that names it', async () => {
    const { voice } = hearing('refresh')
    const { fake, glasses, life } = world({ voice })
    const heard: number[] = []
    life.own(glasses.listen(sound => void heard.push(sound.pcm.length)))
    await settle()
    fake.foreground()
    fake.hold('unknown')
    await settle(50)
    fake.hold('right')
    await settle(50)
    fake.background()
    fake.release('right')
    fake.release('ring')
    await settle()
    fake.sound(tone(200))
    expect(heard).toEqual([])
    fake.release('unknown')
    await settle()
    fake.sound(tone(200))
    expect(heard).toEqual([tone(200).length])
  })

  it('records a fresh press of a touchpad whose hold a release that named none dropped', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake } = world({ voice })
    await settle()
    fake.hold('right')
    await settle(50)
    fake.foreground()
    fake.background()
    fake.hold('ring')
    await settle(50)
    fake.release('unknown')
    fake.release('right')
    await settle()
    fake.hold('ring')
    await settle(50)
    fake.sound(tone(600))
    fake.release('ring')
    await settle()
    expect(asked).toHaveLength(1)
    expect(asked[0]).toBeCloseTo(0.6)
  })

  it('keeps the listeners from hearing at a release that names no touchpad under a notification, until it goes', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, glasses, life } = world({ voice })
    const heard: number[] = []
    life.own(glasses.listen(sound => void heard.push(sound.pcm.length)))
    await settle()
    fake.foreground()
    fake.hold('unknown')
    await settle(50)
    fake.sound(tone(800))
    fake.release('unknown')
    await settle()
    fake.sound(tone(200))
    expect([asked, heard]).toEqual([[], []])
    fake.background()
    await settle()
    fake.sound(tone(200))
    expect(heard).toEqual([tone(200).length])
  })

  it('sends nothing of a covered hold whose release comes after its longest length, before the shell could end it', async () => {
    const { voice, asked } = hearing('refresh')
    voice.maxHoldMs = 2_000
    const { fake } = world({ voice })
    await settle()
    fake.hold('right')
    await settle(50)
    fake.sound(tone(800))
    fake.foreground()
    const at = performance.now()
    vi.spyOn(performance, 'now').mockReturnValue(at + 3_000)
    vi.setSystemTime(Date.now() - 60_000)
    fake.release('right')
    await settle(10)
    expect(asked).toEqual([])
  })

  it('sends a covered hold released within its longest length, though the wall clock jumped forward', async () => {
    const { voice, asked } = hearing('refresh')
    voice.maxHoldMs = 2_000
    const { fake } = world({ voice })
    await settle()
    fake.hold('right')
    await settle(50)
    fake.sound(tone(800))
    fake.foreground()
    vi.setSystemTime(Date.now() + 3_000)
    fake.release('right')
    await settle(10)
    expect(asked).toHaveLength(1)
  })

  it('asks no microphone again for a covered hold past its longest length when the notification goes, and drops it', async () => {
    const { voice, asked } = hearing('refresh')
    voice.maxHoldMs = 2_000
    const { fake, front } = world({ voice })
    await settle()
    fake.hold('right')
    await settle(50)
    fake.sound(tone(800))
    fake.foreground()
    const at = performance.now()
    vi.spyOn(performance, 'now').mockReturnValue(at + 3_000)
    fake.mic = null
    fake.calls.length = 0
    fake.background()
    await settle(10)
    expect(fake.calls.filter(call => call === 'mic open')).toEqual([])
    expect(front()).toBe('')
    fake.release('right')
    await settle(10)
    expect(asked).toEqual([])
  })

  it('keeps a hold of another touchpad that nothing covered when a touchpad in doubt is pressed again', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake } = world({ voice })
    await settle()
    fake.hold('right')
    await settle(50)
    fake.foreground()
    fake.background()
    fake.hold('left')
    await settle(50)
    fake.hold('right')
    await settle(50)
    fake.sound(tone(600))
    fake.release('left')
    await settle()
    expect(asked).toHaveLength(1)
    expect(asked[0]).toBeCloseTo(0.6)
  })

  it('tells the app nothing of a refused open that came after the hold that asked for it ended, when the microphone was not open', async () => {
    const { voice } = hearing('refresh')
    const { fake, glasses, life } = world({ voice })
    const told: boolean[] = []
    life.own(glasses.onMic(open => void told.push(open)))
    await settle()
    let refuse = (_: boolean) => {}
    fake.bridge.audioControl = on => (on ? new Promise<boolean>(done => (refuse = done)) : Promise.resolve(true))
    fake.hold()
    fake.release()
    await settle(10)
    refuse(false)
    await settle(10)
    expect([told, glasses.micOpen]).toEqual([[], false])
  })

  it('asks no second open for a covered hold past its longest length when the first open answers late, and closes the microphone', async () => {
    const { voice, asked } = hearing('refresh')
    voice.maxHoldMs = 2_000
    const { fake } = world({ voice })
    await settle()
    const calls: boolean[] = []
    let first = (_: boolean) => {}
    let once = true
    fake.bridge.audioControl = on => {
      calls.push(on)
      if (on && once) {
        once = false
        return new Promise<boolean>(done => (first = done))
      }
      return Promise.resolve(true)
    }
    fake.hold('right')
    fake.foreground()
    fake.background()
    const at = performance.now()
    vi.spyOn(performance, 'now').mockReturnValue(at + 3_000)
    first(true)
    await settle(10)
    expect(calls).toEqual([true, false])
    expect(asked).toEqual([])
  })

  it('lets the listeners hear when a notification goes after a covered hold passed its longest length, before the shell ended it', async () => {
    const { voice, asked } = hearing('refresh')
    voice.maxHoldMs = 2_000
    const { fake, glasses, life } = world({ voice })
    const heard: number[] = []
    life.own(glasses.listen(sound => void heard.push(sound.pcm.length)))
    await settle()
    fake.hold('right')
    await settle(50)
    fake.sound(tone(800))
    fake.foreground()
    const at = performance.now()
    vi.spyOn(performance, 'now').mockReturnValue(at + 3_000)
    fake.background()
    await settle(10)
    fake.sound(tone(200))
    expect(heard).toEqual([tone(200).length])
    expect(asked).toEqual([])
  })

  it('sends a hold of no named touchpad released after the doubt of another touchpad ran out, before the shell ended that doubt', async () => {
    const { voice, asked } = hearing('refresh')
    voice.maxHoldMs = 2_000
    const { fake } = world({ voice })
    await settle()
    fake.hold('right')
    await settle(50)
    fake.foreground()
    fake.background()
    await settle(2_000)
    fake.hold('unknown')
    await settle(50)
    fake.sound(tone(600))
    const at = performance.now()
    vi.spyOn(performance, 'now').mockReturnValue(at + 5_000)
    fake.release('unknown')
    await settle(10)
    expect(asked).toHaveLength(1)
  })

  it("goes on with a command a phone's notification covered while it was being decided", async () => {
    const { fake, ran } = world({
      voice: { transcribe: audio => new Promise(done => setTimeout(() => done(audio.seconds > 0 ? 'refresh' : ''), 1_000)) },
    })
    await settle()
    await say(fake)
    fake.foreground()
    fake.background()
    await settle(2_000)
    expect(ran).toEqual(['refresh'])
  })

  it("calls the transcriber and the model as the app's own, so that one written as a class still reads its own fields", async () => {
    class Heard {
      words = 'something else entirely'
      async transcribe() {
        return this.words
      }
    }
    class Chooser {
      asked: string[] = []
      async choose(question: { words: string }) {
        this.asked.push(question.words)
        return {}
      }
    }
    const model = new Chooser()
    const voice: VoiceOptions = new Heard()
    voice.model = model
    const { fake } = world({ voice })
    await settle()
    await say(fake)
    await settle()
    expect(model.asked).toEqual(['something else entirely'])
  })

  it('records nothing for a hold when a screen was opened and left as the app was asked how long a hold may be', async () => {
    const { voice, asked } = hearing('refresh')
    const onListen = vi.fn()
    voice.onListen = onListen
    const { fake, router } = world({ voice })
    await settle()
    Object.defineProperty(voice, 'maxHoldMs', {
      get: () => {
        router.open({ id: 'child', view: () => text({ body: 'Child' }) })
        router.back()
        return 5_000
      },
    })
    await say(fake)
    await settle()
    expect([asked, onListen.mock.calls.length]).toEqual([[], 0])
  })

  it('records nothing at a second event of a press that was turned away because the screen changed under it', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, router } = world({ voice })
    await settle()
    let once = true
    Object.defineProperty(voice, 'maxHoldMs', {
      get: () => {
        if (once) router.replace({ id: 'other', view: () => text({ body: 'Other' }) })
        once = false
        return 5_000
      },
    })
    fake.hold()
    fake.hold()
    await settle(50)
    fake.sound(tone(400))
    fake.sound(tone(400))
    fake.release()
    await settle()
    expect(asked).toEqual([])
    await say(fake)
    expect(asked).toHaveLength(1)
  })

  it('lets nothing of what a turn left behind throw reach whoever changed the screen, only a sentence of its own', async () => {
    const { fake, router } = world({
      voice: {
        transcribe: (_audio, turn) => {
          turn?.own(() => {
            throw new Error('what was said in the turn')
          })
          return new Promise<string>(() => {})
        },
      },
    })
    await settle()
    await say(fake)
    const reported = vi.fn()
    vi.stubGlobal('reportError', reported)
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    let thrown: unknown
    try {
      router.open({ id: 'other', view: () => text({ body: 'Other' }) })
    } catch (error) {
      thrown = error
    }
    await settle()
    expect(thrown).toBeUndefined()
    expect(logged).not.toHaveBeenCalled()
    expect(reported.mock.calls.map(([error]) => String(error))).toEqual([TURN_END])
    expect(reported.mock.calls.map(([error]) => (error as Error).cause)).toEqual([undefined])
    expect(fake.lines()).toContain('Other')
  })

  it('runs what was said, and lets only a sentence of its own out, when what the turn left behind throws as the turn ends', async () => {
    const { fake, ran } = world({
      voice: {
        transcribe: async (_audio, turn) => {
          turn?.own(() => {
            throw new Error('what was said in the turn')
          })
          return 'refresh'
        },
      },
    })
    await settle()
    const reported = vi.fn()
    vi.stubGlobal('reportError', reported)
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    await say(fake)
    await settle()
    expect(ran).toEqual(['refresh'])
    expect(logged).not.toHaveBeenCalled()
    expect(reported.mock.calls.map(([error]) => String(error))).toEqual([TURN_END])
  })

  it('runs nothing that was said when finding the action that was meant replaces the screen', async () => {
    const places: { router?: Router } = {}
    let finding = false
    const { fake, ran, router } = world({
      voice: { transcribe: async () => null, agents: [() => ((finding = true), { kind: 'sure', action: 'refresh' })] },
      home: ({ refresh }) => ({
        id: 'home',
        view: () => text({ body: 'Home' }),
        actions: () => {
          if (finding) places.router?.replace({ id: 'other', view: () => text({ body: 'Other' }) })
          finding = false
          return [refresh]
        },
      }),
    })
    places.router = router
    await settle()
    await say(fake)
    await settle()
    expect([router.current.id, ran]).toEqual(['other', []])
  })

  it('records nothing for a hold when what the turn before it left behind opens a screen and goes back', async () => {
    const places: { router?: Router } = {}
    const asked: number[] = []
    let turns = 0
    const { fake, router } = world({
      voice: {
        transcribe: (audio, turn) => {
          if (turns++ > 0) return Promise.resolve((asked.push(audio.seconds), 'refresh'))
          turn?.own(() => {
            places.router?.open({ id: 'child', view: () => text({ body: 'Child' }) })
            places.router?.back()
          })
          return new Promise<string>(() => {})
        },
      },
    })
    places.router = router
    await settle()
    await say(fake)
    await say(fake)
    await settle()
    expect([turns, asked]).toEqual([1, []])
    await say(fake)
    expect(asked).toHaveLength(1)
  })

  it('lets nothing of what a turn left behind throw reach whoever ends the app, only a sentence of its own', async () => {
    const { fake, life } = world({
      voice: {
        transcribe: (_audio, turn) => {
          turn?.own(() => {
            throw new Error('what was said in the turn')
          })
          return new Promise<string>(() => {})
        },
      },
    })
    await settle()
    await say(fake)
    const reported = vi.fn()
    vi.stubGlobal('reportError', reported)
    expect(() => life.end()).not.toThrow()
    expect(reported.mock.calls.map(([error]) => String(error))).toEqual([TURN_END])
  })

  it('ends what a turn left behind when the app ends, also when the turn was still being decided', async () => {
    let ended = 0
    const { fake, life } = world({
      voice: { transcribe: (_audio, turn) => (turn?.own(() => void ended++), new Promise<string>(() => {})) },
    })
    await settle()
    await say(fake)
    life.end()
    expect(ended).toBe(1)
  })

  it('says that voice did not work, and is busy no longer, when the app throws as it is asked how long a turn may take', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, front, shell } = world({ voice })
    await settle()
    Object.defineProperty(voice, 'timeoutMs', {
      get: () => {
        throw new Error('what the app would not have in a log')
      },
    })
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const reported = vi.fn()
    vi.stubGlobal('reportError', reported)
    await say(fake)
    await settle(100)
    expect([shell.busy, front(), asked, logged.mock.calls.length]).toEqual([false, 'Voice did not work', [], 0])
    expect(reported.mock.calls.map(([error]) => String(error))).toEqual([
      'Error: Earshot: a listener of the settings of a voice turn threw.',
    ])
  })

  it('records once for one press: no second recording after the first ran its full length and its turn was called off', async () => {
    const asked: number[] = []
    const { fake, router } = world({
      voice: { maxHoldMs: 1_000, transcribe: audio => (asked.push(audio.seconds), new Promise<string>(() => {})) },
    })
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(400))
    fake.sound(tone(400))
    await settle(1_000)
    expect(asked).toHaveLength(1)
    router.open({ id: 'child', view: () => text({ body: 'Child' }) })
    fake.hold()
    await settle(50)
    fake.sound(tone(400))
    fake.sound(tone(400))
    fake.release()
    await settle(50)
    expect(asked).toHaveLength(1)
    await say(fake)
    expect(asked).toHaveLength(2)
  })

  it('takes no microphone for a shell that the app ended as it was asked how long a hold may be', async () => {
    const life = new Lifetime()
    const mine = life.child()
    const fake = fakeBridge()
    const glasses = new Glasses(life, fake.bridge)
    const { voice } = hearing('refresh')
    Object.defineProperty(voice, 'maxHoldMs', { get: () => (mine.end(), 5_000) })
    new Shell(mine, glasses, new Router({ home: { id: 'home', view: () => text({ body: 'Home' }) } }), { voice })
    const heard: number[] = []
    life.own(glasses.listen(sound => void heard.push(sound.pcm.length)))
    await settle()
    fake.hold()
    await settle(50)
    fake.release()
    fake.sound(tone(200))
    expect(heard).toEqual([tone(200).length])
    life.end()
  })

  it('keeps what is said in a press from other listeners for as long as hold events of that press keep coming, and records it once', async () => {
    const asked: number[] = []
    const { fake, glasses, life } = world({
      voice: { maxHoldMs: 1_000, transcribe: async audio => (asked.push(audio.seconds), '') },
    })
    const heard: number[] = []
    life.own(glasses.listen(sound => void heard.push(sound.pcm.length)))
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(400))
    fake.sound(tone(400))
    await settle(700)
    fake.hold()
    await settle(1_500)
    fake.sound(tone(200))
    expect([heard, asked.length]).toEqual([[], 1])
    await settle(600)
    fake.sound(tone(200))
    expect(heard).toEqual([tone(200).length])
  })

  it('shows the notice a screen gave as it left, though a turn that was being decided on it is called off with it', async () => {
    const { fake, front, router, shell } = world({ voice: { transcribe: () => new Promise<string>(() => {}) } })
    router.open({
      id: 'child',
      view: () => text({ body: 'Child' }),
      enter: left => void left.own(() => shell.notice('Saved')),
    })
    await settle()
    await say(fake)
    expect(shell.busy).toBe(true)
    router.back()
    await settle()
    expect([shell.busy, front()]).toEqual([false, 'Saved'])
  })

  it('takes a notice away with the turn when a touch calls the turn off, as it always did', async () => {
    const { fake, front, shell } = world({ voice: { transcribe: () => new Promise<string>(() => {}) } })
    await settle()
    await say(fake)
    shell.notice('In between')
    await settle(100)
    expect(front()).toBe('In between')
    fake.tap()
    await settle(100)
    expect([shell.busy, front()]).toEqual([false, ''])
  })

  it('says that no answer came in time, and is busy no longer, when the app itself ended the lifetime it was given for the turn', async () => {
    const turns: Lifetime[] = []
    const { fake, front, shell } = world({
      voice: { timeoutMs: 5_000, transcribe: (_audio, turn) => (turn && turns.push(turn), new Promise<string>(() => {})) },
    })
    await settle()
    await say(fake)
    turns[0].end()
    await settle(5_000)
    expect([shell.busy, front()]).toEqual([false, 'No answer in time'])
  })

  it('leaves no wait behind when a turn is called off: nothing is said of a late answer after it', async () => {
    const { fake, front, router } = world({ voice: { timeoutMs: 5_000, transcribe: () => new Promise<string>(() => {}) } })
    await settle()
    await say(fake)
    router.open({ id: 'child', view: () => text({ body: 'Child' }) })
    const waiting = vi.getTimerCount()
    await settle(6_000)
    expect(front()).toBe('')
    router.back()
    await settle()
    await say(fake)
    expect(vi.getTimerCount()).toBeLessThanOrEqual(waiting + 2)
  })

  it('keeps a press from other listeners for as long as the app now says a hold may be, asked anew at each event of the press', async () => {
    const { voice } = hearing('')
    voice.maxHoldMs = 1_000
    const { fake, glasses, life } = world({ voice })
    const heard: number[] = []
    life.own(glasses.listen(sound => void heard.push(sound.pcm.length)))
    await settle()
    fake.hold()
    await settle(500)
    voice.maxHoldMs = 5_000
    fake.hold()
    await settle(2_500)
    fake.sound(tone(200))
    expect(heard).toEqual([])
  })

  it('calls what an app gave as a transcriber, and as the work of an action, though it has a call of its own that is none', async () => {
    const said: string[] = []
    const ran: string[] = []
    const strange = <Given extends (...given: never[]) => unknown>(given: Given): Given => Object.assign(given, { call: undefined })
    const act = action({ id: 'refresh', say: 'Refresh', risk: 'safe', run: strange(() => void ran.push('refresh')) })
    const { fake } = world({
      voice: { transcribe: strange(async () => (said.push('heard'), 'refresh')) },
      home: () => ({ id: 'home', view: () => text({ body: 'Home' }), actions: () => [act] }),
    })
    await settle()
    await say(fake)
    await settle()
    expect([said, ran]).toEqual([['heard'], ['refresh']])
    expect((await act.run()).done).toBe(true)
  })

  it('takes a notice the app gave during a hold away with the hold when a double tap calls the hold off: it is carried over a change of screen only', async () => {
    const { voice } = hearing('refresh')
    const { fake, front, shell } = world({ voice })
    await settle()
    fake.hold()
    await settle(50)
    shell.notice('Timer changed')
    await settle(50)
    const during = front().includes('Timer changed')
    fake.double()
    await settle(100)
    expect([during, front()]).toEqual([true, ''])
  })

  it.each([
    ['the app gave before the screen changed', false],
    ['the screen that came gave as it was entered', true],
  ])('leaves a notice %s to its own time at the release of a press whose hold the change of screen had ended', async (_which, entering) => {
    const made: { shell?: Shell } = {}
    const { voice } = hearing('refresh')
    const { fake, front, router, shell } = world({ voice })
    made.shell = shell
    await settle()
    fake.hold()
    await settle(50)
    if (!entering) shell.notice('Timer changed')
    router.open({ id: 'child', enter: () => void (entering && made.shell?.notice('Timer changed')), view: () => text({ body: 'Child' }) })
    await settle(100)
    const atTheChange = front()
    fake.release()
    await settle(100)
    const atTheRelease = front()
    await settle(10_000)
    expect([atTheChange, atTheRelease, front()]).toEqual(['Timer changed', 'Timer changed', ''])
  })

  it('records nothing for a hold when the screen was replaced as the app was asked how long a hold may be', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, router, front } = world({ voice })
    await settle()
    let once = true
    Object.defineProperty(voice, 'maxHoldMs', {
      get: () => {
        if (once) router.replace({ id: 'other', view: () => text({ body: 'Other' }) })
        once = false
        return 5_000
      },
    })
    fake.hold()
    await settle(50)
    expect([fake.mic, front()]).toEqual([null, ''])
    fake.sound(tone(400))
    fake.sound(tone(400))
    fake.release()
    await settle()
    expect(asked).toEqual([])
  })

  it('takes a press again once that touchpad is let go after its hold was called off, though the other one is still down', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, router } = world({ voice })
    await settle()
    fake.hold('right')
    fake.hold('left')
    await settle(50)
    router.open({ id: 'child', view: () => text({ body: 'Child' }) })
    fake.release('right')
    fake.hold('right')
    await settle(50)
    fake.sound(tone(400))
    fake.sound(tone(400))
    fake.release('right')
    await settle(50)
    expect(asked).toHaveLength(1)
  })

  it('runs nothing that was said when what a turn left behind opens a screen and goes back as the turn ends', async () => {
    const places: { router?: Router } = {}
    const { fake, ran, router } = world({
      voice: {
        transcribe: async (_audio, turn) => {
          turn?.own(() => {
            places.router?.open({ id: 'child', view: () => text({ body: 'Child' }) })
            places.router?.back()
          })
          return 'refresh'
        },
      },
    })
    places.router = router
    await settle()
    await say(fake)
    await settle()
    expect(ran).toEqual([])
  })

  it('hands no sound to a transcriber that the app gave only as the screen was replaced', async () => {
    const asked: number[] = []
    const { voice } = hearing()
    const { fake, router } = world({ voice })
    await settle()
    Object.defineProperty(voice, 'transcribe', {
      get: () => {
        router.replace({ id: 'other', view: () => text({ body: 'Other' }) })
        return async (audio: { seconds: number }) => (asked.push(audio.seconds), 'refresh')
      },
    })
    await say(fake)
    await settle()
    expect(asked).toEqual([])
  })

  it('asks no model that the app gave only as the screen was replaced', async () => {
    const questions: string[] = []
    const { voice } = hearing('something else entirely')
    const { fake, router } = world({ voice })
    await settle()
    voice.model = {
      get choose() {
        router.replace({ id: 'other', view: () => text({ body: 'Other' }) })
        return async (question: { words: string }) => (questions.push(question.words), {})
      },
    }
    await say(fake)
    await settle()
    expect(questions).toEqual([])
  })

  it('hands what was not transcribed to an agent without reading the model of the app, which only navigation needs', async () => {
    const got: string[] = []
    const voice: VoiceOptions = {
      transcribe: async () => null,
      agents: [async heard => (got.push(heard.words), { kind: 'handled' })],
    }
    Object.defineProperty(voice, 'model', {
      get: () => {
        throw new Error('no model without the network')
      },
    })
    const { fake } = world({ voice })
    await settle()
    await say(fake)
    await settle()
    expect(got).toEqual([''])
  })

  it('sends nothing to the transcriber when a screen was opened and left as the app was asked how long a turn may take', async () => {
    const { voice, asked } = hearing('open ben')
    const { fake, router } = world({ voice })
    await settle()
    Object.defineProperty(voice, 'timeoutMs', {
      get: () => {
        router.open({ id: 'child', view: () => text({ body: 'Child' }) })
        router.back()
        return 5_000
      },
    })
    await say(fake)
    await settle()
    expect(asked).toEqual([])
  })

  it('hands the words to no agent when the screen changed while they were being heard: the turn ends there, as it always did', async () => {
    let heard: (words: string) => void = () => {}
    const took: string[] = []
    const { fake, front, router, shell } = world({
      voice: {
        transcribe: () => new Promise<string>(done => (heard = done)),
        agents: [({ words }) => (took.push(words), { kind: 'handled', say: 'Lap recorded' })],
      },
    })
    await settle()
    await say(fake)
    router.open({ id: 'other', view: () => text({ body: 'Other' }) })
    heard('record lap')
    await settle()
    expect([took, shell.busy, front()]).toEqual([[], false, ''])
  })

  it('takes its own card down at once when the screen changes while an agent of the app is at work, and still says what the agent then says', async () => {
    let answer: (verdict: { kind: 'handled'; say: string }) => void = () => {}
    const { voice } = hearing('remember the milk')
    voice.agents = [() => new Promise(done => (answer = done))]
    const { fake, front, router, shell } = world({ voice })
    await settle()
    await say(fake)
    const before = front()
    router.open({ id: 'other', view: () => text({ body: 'Other' }) })
    await settle()
    const atTheChange = [shell.busy, front()]
    answer({ kind: 'handled', say: 'Saved' })
    await settle()
    expect([before, atTheChange, [shell.busy, front()]]).toEqual(['"remember the milk"', [true, ''], [false, 'Saved']])
  })

  it('calls a turn off at a touch on a screen that came while an agent of the app is at work on it, and does nothing else: the lifetime the agent was given ends, and the next double tap goes back', async () => {
    let answer: (verdict: { kind: 'handled'; say: string }) => void = () => {}
    const ended: boolean[] = []
    const { voice } = hearing('remember the milk')
    voice.agents = [
      ({ life }) => {
        life?.own(() => void ended.push(true))
        return new Promise(done => (answer = done))
      },
    ]
    const { fake, front, router, shell } = world({ voice })
    await settle()
    await say(fake)
    router.open({ id: 'other', view: () => text({ body: 'Other' }) })
    await settle()
    fake.double()
    await settle()
    const atTheTouch = [router.depth, shell.busy, [...ended]]
    answer({ kind: 'handled', say: 'Saved' })
    await settle()
    const said = front()
    fake.double()
    await settle()
    expect([atTheTouch, said, router.depth]).toEqual([[2, false, [true]], '', 1])
  })

  it.each([
    [
      'what kind it is',
      (opens: () => void) => {
        let kinds = 0
        let says = 0
        return {
          get kind() {
            if (++kinds === 3) opens()
            return 'handled' as const
          },
          get say() {
            return ++says === 1 ? 'Saved' : 'Updated'
          },
        }
      },
    ],
    [
      'what it says',
      (opens: () => void) => {
        let says = 0
        return {
          kind: 'handled' as const,
          get say() {
            if (++says === 1) return 'Saved'
            opens()
            return 'Updated'
          },
        }
      },
    ],
  ])(
    'says what a handled answer said as it came when the screen changed again as %s was read once more, after the agent went to another screen and came back',
    async (_what, answer) => {
      const made: { router?: Router } = {}
      const { voice } = hearing('count one more')
      voice.transcribe = async () => null
      voice.agents = [
        () => {
          made.router?.open({ id: 'progress', view: () => text({ body: 'Counting' }) })
          made.router?.back()
          return answer(() => made.router?.open({ id: 'later', view: () => text({ body: 'Later' }) }))
        },
      ]
      const { fake, front, router } = world({ voice, home: () => ({ id: 'stock', view: () => text({ title: 'Stock', body: 'Count' }) }) })
      made.router = router
      await settle()
      await say(fake)
      await settle(100)
      expect([fake.lines()[0], front()]).toEqual(['Later', 'Saved'])
    },
  )

  it('says what a handled answer said as it came when reading its kind once more opened a screen and left it again, after the agent went to another screen and came back', async () => {
    const made: { router?: Router } = {}
    let kinds = 0
    let says = 0
    const { voice } = hearing('count one more')
    voice.transcribe = async () => null
    voice.agents = [
      () => {
        made.router?.open({ id: 'progress', view: () => text({ body: 'Counting' }) })
        made.router?.back()
        return {
          get kind() {
            if (++kinds === 3) {
              made.router?.open({ id: 'later', view: () => text({ body: 'Later' }) })
              made.router?.back()
            }
            return 'handled' as const
          },
          get say() {
            return ++says === 1 ? 'Saved' : 'Updated'
          },
        }
      },
    ]
    const { fake, front, router } = world({ voice, home: () => ({ id: 'stock', view: () => text({ title: 'Stock', body: 'Count' }) }) })
    made.router = router
    await settle()
    await say(fake)
    await settle(100)
    expect([kinds, says, front()]).toEqual([3, 1, 'Saved'])
  })

  it('reads what a handled answer says no second time when the screen changed again as its kind was read once more, after the agent went to another screen and came back', async () => {
    const made: { router?: Router } = {}
    let kinds = 0
    let says = 0
    const { voice } = hearing('count one more')
    voice.transcribe = async () => null
    voice.agents = [
      () => {
        made.router?.open({ id: 'progress', view: () => text({ body: 'Counting' }) })
        made.router?.back()
        return {
          get kind() {
            if (++kinds === 3) made.router?.open({ id: 'later', view: () => text({ body: 'Later' }) })
            return 'handled' as const
          },
          get say() {
            says++
            return 'Saved'
          },
        }
      },
    ]
    const { fake, router } = world({ voice, home: () => ({ id: 'stock', view: () => text({ title: 'Stock', body: 'Count' }) }) })
    made.router = router
    await settle()
    await say(fake)
    await settle(100)
    expect([kinds, says]).toEqual([3, 1])
  })

  it('reads the kind of an answer no third time when its turn ends on another screen than the one its words were said on', async () => {
    const made: { router?: Router } = {}
    let kinds = 0
    const { voice } = hearing('save it')
    voice.agents = [
      () => {
        made.router?.open({ id: 'result', view: () => text({ body: 'Result' }) })
        return {
          get kind() {
            kinds++
            return 'handled' as const
          },
          say: 'Saved',
        }
      },
    ]
    const { fake, front, router } = world({ voice })
    made.router = router
    await settle()
    await say(fake)
    await settle(100)
    expect([kinds, front()]).toEqual([2, 'Saved'])
  })

  it('says what an agent has to say when it only makes its answer a handled one as the turn ends, also after it went to another screen and came back', async () => {
    const made: { router?: Router } = {}
    const did: string[] = []
    const preview = action({ id: 'preview', say: 'Preview', risk: 'safe', run: () => void did.push('preview') })
    const { voice } = hearing('do it', 'do it')
    voice.agents = [
      ({ life }) => {
        made.router?.open({ id: 'progress', view: () => text({ body: 'Working' }) })
        made.router?.back()
        const verdict = { kind: 'sure' as const, action: 'preview' }
        life?.own(() => void Object.assign(verdict, { kind: 'handled', say: 'Saved' }))
        return verdict
      },
    ]
    const { fake, front, router } = world({
      voice,
      home: () => ({ id: 'home', actions: () => [preview], view: () => text({ body: 'Home' }) }),
    })
    made.router = router
    await settle()
    await say(fake)
    await settle(100)
    expect([did, front()]).toEqual([[], 'Saved'])
  })

  it('says what an agent that handled the words has to say as it stands once what it left behind has run, also when the agent went to another screen and came back', async () => {
    const made: { router?: Router } = {}
    const { voice } = hearing('count one more')
    voice.transcribe = async () => null
    voice.agents = [
      ({ life }) => {
        made.router?.open({ id: 'progress', view: () => text({ body: 'Counting' }) })
        made.router?.back()
        const verdict = { kind: 'handled' as const, say: 'Saved' }
        life?.own(() => void (verdict.say = 'Already saved'))
        return verdict
      },
    ]
    const { fake, front, router } = world({ voice, home: () => ({ id: 'stock', view: () => text({ title: 'Stock', body: 'Count' }) }) })
    made.router = router
    await settle()
    await say(fake)
    await settle(100)
    expect(front()).toBe('Already saved')
  })

  it.each([
    [
      'what kind it is',
      (holds: () => void) => {
        let reads = 0
        return {
          get kind() {
            if (++reads === 3) holds()
            return 'handled' as const
          },
          say: 'Saved',
        }
      },
    ],
    [
      'what it says',
      (holds: () => void) => {
        let reads = 0
        return {
          kind: 'handled' as const,
          get say() {
            if (++reads === 2) holds()
            return 'Saved'
          },
        }
      },
    ],
  ])(
    'shows nothing more of a turn whose agent went to another screen and came back, when a new hold began as %s was read again: the glasses say that they listen',
    async (_what, answer) => {
      const made: { fake?: ReturnType<typeof fakeBridge>; router?: Router } = {}
      let held = false
      const { voice } = hearing('count one more')
      voice.transcribe = async () => null
      voice.agents = [
        () => {
          made.router?.open({ id: 'progress', view: () => text({ body: 'Counting' }) })
          made.router?.back()
          return answer(() => void (held || ((held = true), made.fake?.hold())))
        },
      ]
      const { fake, front, router } = world({ voice, home: () => ({ id: 'stock', view: () => text({ title: 'Stock', body: 'Count' }) }) })
      made.fake = fake
      made.router = router
      await settle()
      await say(fake)
      await settle(100)
      expect([held, front().split(' ')[0]]).toEqual([true, 'Listening'])
    },
  )

  it('reads what a handled answer says no second time when a new hold began as its kind was read again, after the agent went to another screen and came back', async () => {
    const made: { fake?: ReturnType<typeof fakeBridge>; router?: Router } = {}
    let kinds = 0
    let says = 0
    const { voice } = hearing('count one more')
    voice.transcribe = async () => null
    voice.agents = [
      () => {
        made.router?.open({ id: 'progress', view: () => text({ body: 'Counting' }) })
        made.router?.back()
        return {
          get kind() {
            if (++kinds === 3) made.fake?.hold()
            return 'handled' as const
          },
          get say() {
            says++
            return 'Saved'
          },
        }
      },
    ]
    const { fake, router } = world({ voice, home: () => ({ id: 'stock', view: () => text({ title: 'Stock', body: 'Count' }) }) })
    made.fake = fake
    made.router = router
    await settle()
    await say(fake)
    await settle(100)
    expect([kinds, says]).toEqual([3, 1])
  })

  it('reads no action of an answer that came as handled and names one once what the agent left behind has run, when the agent went to another screen and came back', async () => {
    const made: { router?: Router } = {}
    let named = 0
    const { voice } = hearing('count one more')
    voice.transcribe = async () => null
    voice.agents = [
      ({ life }) => {
        made.router?.open({ id: 'progress', view: () => text({ body: 'Counting' }) })
        made.router?.back()
        const verdict = { kind: 'handled' as const, say: 'Saved' }
        life?.own(
          () =>
            void Object.defineProperties(verdict, {
              kind: { value: 'sure' },
              action: { get: () => (named++, 'refresh') },
            }),
        )
        return verdict
      },
    ]
    const { fake, front, ran, router } = world({ voice })
    made.router = router
    await settle()
    await say(fake)
    await settle(100)
    expect([named, ran, front()]).toEqual([0, [], ''])
  })

  it('says nothing for an agent that went to another screen and came back, when what it left behind takes its handled answer back', async () => {
    const made: { router?: Router } = {}
    let count = 0
    const { voice } = hearing('count one more')
    voice.transcribe = async () => null
    voice.agents = [
      ({ life }) => {
        made.router?.open({ id: 'progress', view: () => text({ body: 'Counting' }) })
        made.router?.back()
        count = 1
        const verdict = { kind: 'handled' as const, say: 'Saved' }
        life?.own(() => void Object.assign(verdict, { kind: 'none' }))
        return verdict
      },
    ]
    const { fake, front, router } = world({
      voice,
      home: () => ({ id: 'stock', view: () => text({ title: 'Stock', body: `Count ${count}` }) }),
    })
    made.router = router
    await settle()
    await say(fake)
    await settle(100)
    expect([front(), fake.lines()]).toEqual(['', ['Stock', 'Count 0']])
  })

  it('leaves a card the screen that came drew itself, at the change and when an agent that was at work then ends with nothing to say', async () => {
    let answer: (verdict: { kind: 'handled' }) => void = () => {}
    const { voice } = hearing('remember the milk')
    voice.agents = [() => new Promise(done => (answer = done))]
    const { fake, front, glasses, router } = world({ voice })
    await settle()
    await say(fake)
    router.open({ id: 'trail', view: () => text({ body: 'Trail' }), enter: () => glasses.overlay('GPS unavailable') })
    await settle()
    const atTheChange = front()
    answer({ kind: 'handled' })
    await settle()
    expect([atTheChange, front()]).toEqual(['GPS unavailable', 'GPS unavailable'])
  })

  it('writes no card of its own over a card the next screen drew, when that screen was opened as the app was asked how long a turn may take', async () => {
    const { voice, asked } = hearing('open ben')
    const { fake, front, glasses, router } = world({ voice })
    await settle()
    let moved = false
    Object.defineProperty(voice, 'timeoutMs', {
      get: () => {
        if (!moved) {
          moved = true
          router.open({ id: 'trail', view: () => text({ body: 'Trail' }), enter: () => glasses.overlay('GPS unavailable') })
        }
        return 5_000
      },
    })
    await say(fake)
    await settle()
    expect([asked, front()]).toEqual([[], 'GPS unavailable'])
  })

  it('leaves a notice the app gave while an agent of the app was at work, at the change of screen and when the agent ends with nothing to say', async () => {
    let answer: (verdict: { kind: 'handled' }) => void = () => {}
    const { voice } = hearing('remember the milk')
    voice.agents = [() => new Promise(done => (answer = done))]
    const { fake, front, router, shell } = world({ voice })
    await settle()
    await say(fake)
    shell.notice('Saved')
    router.open({ id: 'other', view: () => text({ body: 'Other' }) })
    await settle(100)
    const atTheChange = front()
    answer({ kind: 'handled' })
    await settle(100)
    expect([atTheChange, front()]).toEqual(['Saved', 'Saved'])
  })

  it('asks no further agent once the screen was left and come back to while an agent of the app was at work', async () => {
    let answer: (verdict: { kind: 'notMine' }) => void = () => {}
    const took: string[] = []
    const { voice } = hearing('tell the team')
    voice.agents = [() => new Promise(done => (answer = done)), ({ words }) => (took.push(words), { kind: 'handled', say: 'Told' })]
    const { fake, front, router, shell } = world({ voice })
    await settle()
    await say(fake)
    router.open({ id: 'child', view: () => text({ body: 'Child' }) })
    router.back()
    answer({ kind: 'notMine' })
    await settle()
    expect([took, shell.busy, front()]).toEqual([[], false, ''])
  })

  it('ends the lifetime a transcriber was given when the screen changes while it is still hearing, so it sends nothing more', async () => {
    const lives: Lifetime[] = []
    const { fake, router, shell } = world({
      voice: { transcribe: (_audio, life) => (life && lives.push(life), new Promise<string>(() => {})) },
    })
    await settle()
    await say(fake)
    const during = lives.map(life => life.ended)
    router.replace({ id: 'other', view: () => text({ body: 'Other' }) })
    expect([during, lives.map(life => life.ended), shell.busy]).toEqual([[false], [true], false])
  })

  it('calls the next turn off at a change of screen while it is still hearing, though the agent of a turn that ran out of time never answered', async () => {
    const { voice } = hearing('remember the milk')
    voice.timeoutMs = 2_000
    voice.agents = [() => new Promise(() => {})]
    const { fake, router, shell } = world({ voice })
    await settle()
    await say(fake)
    await settle(3_000)
    voice.transcribe = () => new Promise<string>(() => {})
    await say(fake)
    const before = shell.busy
    router.open({ id: 'other', view: () => text({ body: 'Other' }) })
    expect([before, shell.busy]).toEqual([true, false])
  })

  it('leaves a turn that began as the one before ran out of time its own time, its own answer and its own end', async () => {
    let turns = 0
    const made: { world?: ReturnType<typeof world> } = {}
    const again = () => {
      const fake = made.world?.fake
      fake?.hold()
      fake?.sound(tone(400))
      fake?.sound(tone(400))
      fake?.release()
    }
    made.world = world({
      voice: {
        timeoutMs: 2_000,
        transcribe: (_audio, life) => {
          if (++turns > 1) return Promise.resolve('refresh')
          life?.own(again)
          return new Promise<string>(() => {})
        },
      },
    })
    const { fake, ran, shell } = made.world
    await settle()
    await say(fake)
    await settle(2_500)
    expect([turns, ran, shell.busy]).toEqual([2, ['refresh'], false])
  })

  it('ends a turn an agent of the app is at work on when the only screen was replaced by one that could not be entered: no screen is left for what it says', async () => {
    let answer: (verdict: { kind: 'handled'; say: string }) => void = () => {}
    const lives: Lifetime[] = []
    const { voice } = hearing('remember the milk')
    voice.agents = [({ life }) => (life && lives.push(life), new Promise(done => (answer = done)))]
    const { fake, front, router, shell } = world({ voice })
    await settle()
    await say(fake)
    let thrown: unknown
    try {
      router.replace({
        id: 'broken',
        view: () => text({ body: 'Broken' }),
        enter: () => {
          throw new Error('could not be entered')
        },
      })
    } catch (error) {
      thrown = error
    }
    const ended = lives.map(life => life.ended)
    answer({ kind: 'handled', say: 'Saved' })
    await settle()
    expect([String(thrown), ended, shell.busy, front()]).toEqual(['Error: could not be entered', [true], false, ''])
  })

  it('takes its own card down when the screen a turn was said on is replaced by one that could not be entered, and still says what the agent then says', async () => {
    let answer: (verdict: { kind: 'handled'; say: string }) => void = () => {}
    const { voice } = hearing('save waypoint')
    voice.agents = [() => new Promise(done => (answer = done))]
    const { fake, front, router, shell } = world({ voice })
    router.open({ id: 'child', view: () => text({ body: 'Child' }) })
    await settle()
    await say(fake)
    const before = front()
    expect(() =>
      router.replace({
        id: 'broken',
        view: () => text({ body: 'Broken' }),
        enter: () => {
          throw new Error('could not be entered')
        },
      }),
    ).toThrow('could not be entered')
    await settle()
    const after = [shell.busy, front()]
    answer({ kind: 'handled', say: 'Saved' })
    await settle()
    expect([before, after, front()]).toEqual(['"save waypoint"', [true, ''], 'Saved'])
  })

  it('reads nothing of what an agent answers after its turn ran out of time', async () => {
    let answer: (verdict: { kind: 'handled'; say: string }) => void = () => {}
    let read = 0
    const { voice } = hearing('remember the milk')
    voice.timeoutMs = 2_000
    voice.agents = [() => new Promise(done => (answer = done))]
    const { fake } = world({ voice })
    await settle()
    await say(fake)
    await settle(3_000)
    answer({
      kind: 'handled',
      get say() {
        read++
        return 'Saved'
      },
    })
    await settle()
    expect(read).toBe(0)
  })

  it('says nothing of what an agent answered on another screen when reading what it says closed the router', async () => {
    let answer: (verdict: { kind: 'handled'; say: string }) => void = () => {}
    const { voice } = hearing('remember the milk')
    voice.agents = [() => new Promise(done => (answer = done))]
    const { fake, front, router } = world({ voice })
    await settle()
    await say(fake)
    router.open({ id: 'other', view: () => text({ body: 'Other' }) })
    await settle()
    answer({
      kind: 'handled',
      get say() {
        router.close()
        return 'Saved'
      },
    })
    await settle()
    expect(front()).toBe('')
  })

  it('runs what an agent chose when the agent tried to go to a screen that could not be entered and none was left: the screen it was said on is still the one', async () => {
    const { voice } = hearing('refresh it')
    const made: { router?: Router } = {}
    voice.transcribe = async () => null
    voice.agents = [
      () => {
        try {
          made.router?.jump({
            id: 'broken',
            view: () => text({ body: 'Broken' }),
            enter: () => {
              throw new Error('could not be entered')
            },
          })
        } catch {
          return { kind: 'sure', action: 'refresh' }
        }
        return { kind: 'notMine' }
      },
    ]
    const { fake, ran, router } = world({ voice })
    made.router = router
    await settle()
    await say(fake)
    await settle()
    expect(ran).toEqual(['refresh'])
  })

  it('reads nothing at all of what an agent answers after its turn ran out of time, not what kind of answer it is either', async () => {
    let answer: (verdict: { kind: 'handled' }) => void = () => {}
    let read = 0
    const { voice } = hearing('remember the milk')
    voice.timeoutMs = 2_000
    voice.agents = [() => new Promise(done => (answer = done))]
    const { fake } = world({ voice })
    await settle()
    await say(fake)
    await settle(3_000)
    answer({
      get kind() {
        read++
        return 'handled' as const
      },
    })
    await settle()
    expect(read).toBe(0)
  })

  it.each([false, true])(
    'says what an agent did though the agent itself ended the lifetime it was given, done with it (having opened another screen: %s)',
    async elsewhere => {
      const { voice } = hearing('remember the milk')
      const made: { router?: Router } = {}
      voice.agents = [
        ({ life }) => {
          if (elsewhere) made.router?.open({ id: 'saved', view: () => text({ body: 'The milk' }) })
          life?.end()
          return { kind: 'handled', say: 'Saved' }
        },
      ]
      const { fake, front, router } = world({ voice })
      made.router = router
      await settle()
      await say(fake)
      await settle(100)
      expect(front()).toBe('Saved')
    },
  )

  it('says what an agent answered on another screen though what the agent left behind takes the words away again as the turn ends', async () => {
    const { voice } = hearing('remember the milk')
    const made: { router?: Router } = {}
    voice.agents = [
      ({ life }) => {
        const verdict: { kind: 'handled'; say?: string } = { kind: 'handled', say: 'Saved' }
        life?.own(() => void delete verdict.say)
        made.router?.open({ id: 'saved', view: () => text({ body: 'The milk' }) })
        return verdict
      },
    ]
    const { fake, front, router } = world({ voice })
    made.router = router
    await settle()
    await say(fake)
    await settle(100)
    expect(front()).toBe('Saved')
  })

  it('shows nothing of an answer whose turn was called off in the moment after it came, and reads nothing of it from then on', async () => {
    let answer: (verdict: { kind: 'handled'; say: string }) => void = () => {}
    let closed = false
    let late = 0
    const { voice } = hearing('remember the milk')
    voice.agents = [() => new Promise(done => (answer = done))]
    const { fake, front, router } = world({ voice })
    await settle()
    await say(fake)
    answer({
      kind: 'handled',
      get say() {
        if (closed) late++
        return 'Saved'
      },
    })
    void Promise.resolve().then(() => {
      closed = true
      router.close()
    })
    await settle()
    expect([late, front()]).toEqual([0, ''])
  })

  it('says what an agent answered on the screen it was said on, though what the agent left behind takes the words away again as the turn ends', async () => {
    const { voice } = hearing('remember the milk')
    voice.agents = [
      ({ life }) => {
        const verdict: { kind: 'handled'; say?: string } = { kind: 'handled', say: 'Saved' }
        life?.own(() => void delete verdict.say)
        return verdict
      },
    ]
    const { fake, front } = world({ voice })
    await settle()
    await say(fake)
    await settle(100)
    expect(front()).toBe('Saved')
  })

  it('reads no more of an answer once reading its kind, as the turn takes the answer up, has called the turn off: nothing is said', async () => {
    let answer: (verdict: { kind: 'handled'; say: string }) => void = () => {}
    let reads = 0
    let says = 0
    const { voice } = hearing('remember the milk')
    voice.agents = [() => new Promise(done => (answer = done))]
    const { fake, front, router } = world({ voice })
    await settle()
    await say(fake)
    router.open({ id: 'other', view: () => text({ body: 'Other' }) })
    await settle()
    answer({
      get kind() {
        if (++reads === 2) router.close()
        return 'handled' as const
      },
      get say() {
        says++
        return 'Saved'
      },
    })
    await settle(100)
    expect([reads, says, front()]).toEqual([2, 0, ''])
  })

  it('asks the screen an agent went to for nothing more when the agent has handled the words there: only what it says is shown', async () => {
    let asked = 0
    const made: { router?: Router } = {}
    const { voice } = hearing('remember the milk')
    voice.transcribe = async () => null
    voice.agents = [
      async () => {
        made.router?.open({ id: 'saved', view: () => (asked++, text({ body: 'The milk' })) })
        await Promise.resolve()
        return { kind: 'handled', say: 'Saved' }
      },
    ]
    const { fake, front, router } = world({ voice })
    made.router = router
    await settle()
    await say(fake)
    await settle(100)
    expect([asked, front()]).toEqual([1, 'Saved'])
  })

  it('draws the screen a turn was said on anew when the agent that handled it went to another screen and came back, having changed what it shows', async () => {
    let count = 0
    const made: { router?: Router } = {}
    const { voice } = hearing('count one more')
    voice.transcribe = async () => null
    voice.agents = [
      () => {
        made.router?.open({ id: 'progress', view: () => text({ body: 'Counting' }) })
        made.router?.back()
        count = 1
        return { kind: 'handled', say: 'Saved' }
      },
    ]
    const { fake, router } = world({ voice, home: () => ({ id: 'stock', view: () => text({ title: 'Stock', body: `Count ${count}` }) }) })
    made.router = router
    await settle()
    await say(fake)
    await settle(60_000)
    expect(fake.lines()).toEqual(['Stock', 'Count 1'])
  })

  it('draws nothing anew for an agent that went to another screen and came back and handled nothing: a redraw is for a turn that was handled', async () => {
    let count = 0
    const made: { router?: Router } = {}
    const { voice } = hearing('count one more')
    voice.transcribe = async () => null
    voice.agents = [
      () => {
        made.router?.open({ id: 'progress', view: () => text({ body: 'Counting' }) })
        made.router?.back()
        count = 1
        return { kind: 'none' }
      },
    ]
    const { fake, router } = world({ voice, home: () => ({ id: 'stock', view: () => text({ title: 'Stock', body: `Count ${count}` }) }) })
    made.router = router
    await settle()
    await say(fake)
    await settle(60_000)
    expect(fake.lines()).toEqual(['Stock', 'Count 0'])
  })

  it('reads no more of an answer once reading what kind it is has called its turn off', async () => {
    let answer: (verdict: { kind: 'handled'; say: string }) => void = () => {}
    let read = 0
    const { voice } = hearing('remember the milk')
    voice.agents = [() => new Promise(done => (answer = done))]
    const { fake, front, router } = world({ voice })
    await settle()
    await say(fake)
    answer({
      get kind() {
        router.close()
        return 'handled' as const
      },
      get say() {
        read++
        return 'Saved'
      },
    })
    await settle()
    expect([read, front()]).toEqual([0, ''])
  })

  it.each([
    [
      'an action to run',
      (count: () => void) => ({
        kind: 'sure' as const,
        get action() {
          count()
          return 'refresh'
        },
      }),
    ],
    [
      'choices to offer',
      (count: () => void) => ({
        kind: 'unsure' as const,
        get candidates() {
          count()
          return []
        },
      }),
    ],
  ])('reads nothing but its kind of an answer that names %s, once the screen has changed: it will not be used', async (_what, verdict) => {
    let answer: (verdict: Verdict) => void = () => {}
    let read = 0
    const { voice } = hearing('do it')
    voice.agents = [() => new Promise(done => (answer = done))]
    const { fake, ran, router } = world({ voice })
    await settle()
    await say(fake)
    router.open({ id: 'other', view: () => text({ body: 'Other' }) })
    await settle()
    answer(verdict(() => void read++))
    await settle()
    expect([read, ran]).toEqual([0, []])
  })

  it('runs the action an agent names as it stands once what the agent left behind has run: one it withdrew there is not run, one it changed there is', async () => {
    const did: string[] = []
    const preview = action({ id: 'preview', say: 'Preview', risk: 'safe', run: () => void did.push('preview') })
    const commit = action({ id: 'commit', say: 'Commit', risk: 'safe', run: () => void did.push('commit') })
    const answers = ['commit', 'gone']
    const { voice } = hearing('do it', 'do it')
    voice.transcribe = async () => null
    voice.agents = [
      ({ life }) => {
        const verdict = { kind: 'sure' as const, action: 'preview' }
        const after = answers.shift() ?? 'preview'
        life?.own(() => void (verdict.action = after))
        return verdict
      },
    ]
    const { fake } = world({ voice, home: () => ({ id: 'home', actions: () => [preview, commit], view: () => text({ body: 'Home' }) }) })
    await settle()
    await say(fake)
    await settle(100)
    const first = [...did]
    await say(fake)
    await settle(100)
    expect([first, did]).toEqual([['commit'], ['commit']])
  })

  it('runs nothing an agent named when what the agent left behind makes its answer one of none as the turn ends', async () => {
    const did: string[] = []
    const preview = action({ id: 'preview', say: 'Preview', risk: 'safe', run: () => void did.push('preview') })
    const { voice } = hearing('do it', 'do it')
    voice.agents = [
      ({ life }) => {
        const verdict = { kind: 'sure' as const, action: 'preview' }
        life?.own(() => void Object.assign(verdict, { kind: 'none' }))
        return verdict
      },
    ]
    const { fake, front } = world({ voice, home: () => ({ id: 'home', actions: () => [preview], view: () => text({ body: 'Home' }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([did, front()]).toEqual([[], 'No match'])
  })

  it('says "No match" for an agent that handled the words and said so, when what it left behind makes its answer one of none as the turn ends', async () => {
    const { voice } = hearing('do it', 'do it')
    voice.agents = [
      ({ life }) => {
        const verdict = { kind: 'handled' as const, say: 'Saved' }
        life?.own(() => void Object.assign(verdict, { kind: 'none' }))
        return verdict
      },
    ]
    const { fake, front } = world({ voice, home: () => ({ id: 'home', view: () => text({ body: 'Home' }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect(front()).toBe('No match')
  })

  it.each([
    [
      'what kind it is',
      (opens: () => void) => {
        let reads = 0
        return {
          get kind() {
            if (++reads === 3) opens()
            return 'sure' as const
          },
          action: 'commit',
        }
      },
    ],
    [
      'the action it names',
      (opens: () => void) => ({
        kind: 'sure' as const,
        get action() {
          opens()
          return 'commit'
        },
      }),
    ],
    [
      'the target it names',
      (opens: () => void) => ({
        kind: 'sure' as const,
        action: 'commit',
        get target() {
          opens()
          return undefined
        },
      }),
    ],
  ])(
    'runs nothing an agent named when reading %s, once what the agent left behind has run, opened another screen: the action of that name there is not the one that was meant',
    async (_what, answer) => {
      const made: { router?: Router } = {}
      const did: string[] = []
      const commit = action({ id: 'commit', say: 'Commit', risk: 'safe', run: () => void did.push('commit here') })
      const other = action({ id: 'commit', say: 'Commit', risk: 'safe', run: () => void did.push('commit there') })
      const { voice } = hearing('do it', 'do it')
      voice.agents = [() => answer(() => made.router?.open({ id: 'there', actions: () => [other], view: () => text({ body: 'There' }) }))]
      const { fake, front, router } = world({
        voice,
        home: () => ({ id: 'home', actions: () => [commit], view: () => text({ body: 'Home' }) }),
      })
      made.router = router
      await settle()
      await say(fake)
      await settle(100)
      expect([did, fake.lines(), front()]).toEqual([[], ['There'], ''])
    },
  )

  it('reads the action an answer names before its target, once each, after what the agent left behind has run', async () => {
    const read: string[] = []
    const did: string[] = []
    const { voice } = hearing('do it', 'do it')
    voice.agents = [
      ({ life }) => {
        life?.own(() => void read.push('left behind'))
        return {
          kind: 'sure' as const,
          get action() {
            read.push('action')
            return 'open'
          },
          get target() {
            read.push('target')
            return 'ana'
          },
        }
      },
    ]
    const { fake, ran } = world({ voice })
    await settle()
    await say(fake)
    await settle(100)
    did.push(...ran)
    expect([read, did]).toEqual([['left behind', 'action', 'target'], ['open Ana']])
  })

  it('reads no more of an answer once reading what kind it is, after what the agent left behind has run, opened another screen', async () => {
    const made: { router?: Router } = {}
    let kinds = 0
    let named = 0
    const commit = action({ id: 'commit', say: 'Commit', risk: 'safe', run: () => {} })
    const { voice } = hearing('do it', 'do it')
    voice.agents = [
      () => ({
        get kind() {
          if (++kinds === 3) made.router?.open({ id: 'there', view: () => text({ body: 'There' }) })
          return 'sure' as const
        },
        get action() {
          named++
          return 'commit'
        },
      }),
    ]
    const { fake, router } = world({ voice, home: () => ({ id: 'home', actions: () => [commit], view: () => text({ body: 'Home' }) }) })
    made.router = router
    await settle()
    await say(fake)
    await settle(100)
    expect([kinds, named]).toEqual([3, 0])
  })

  it('runs nothing an agent named when reading what kind it is, once what the agent left behind has run, ended the app', async () => {
    const made: { life?: Lifetime } = {}
    const did: string[] = []
    let kinds = 0
    const commit = action({ id: 'commit', say: 'Commit', risk: 'safe', run: () => void did.push('commit') })
    const { voice } = hearing('do it', 'do it')
    voice.agents = [
      () => ({
        get kind() {
          if (++kinds === 3) made.life?.end()
          return 'sure' as const
        },
        action: 'commit',
      }),
    ]
    const { fake, life } = world({ voice, home: () => ({ id: 'home', actions: () => [commit], view: () => text({ body: 'Home' }) }) })
    made.life = life
    await settle()
    await say(fake)
    await settle(100)
    expect([kinds, did]).toEqual([3, []])
  })

  it('tells the navigator what "choose this one" stands for by reading the action the list has, then its name, then the row under the cursor, as `main` reads them', async () => {
    const read: string[] = []
    let asked: string[] = []
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'north', say: 'North', value: 'north' }],
      run: () => {},
    })
    Object.defineProperty(open, 'id', { get: () => (read.push('name'), 'open') })
    Object.defineProperty(open, 'targets', {
      value: () => [
        {
          get id() {
            read.push('row')
            return 'north'
          },
          say: 'North',
        },
      ],
    })
    const view = list({ title: 'Trail', action: open })
    Object.defineProperty(view, 'action', { get: () => (read.push('action'), open) })
    const { fake } = world({
      voice: {
        transcribe: async () => 'which one',
        model: { choose: async () => ((asked = read.slice(read.lastIndexOf('action')).slice(0, 3)), {}) },
      },
      home: () => ({ id: 'trail', actions: () => [open], view: () => view }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect(asked).toEqual(['action', 'name', 'row'])
  })

  it('says what an agent that handled the words has to say as it stands once what it left behind has run, when that put other words in their place', async () => {
    const { voice } = hearing('do it', 'do it')
    voice.agents = [
      ({ life }) => {
        const verdict = { kind: 'handled' as const, say: 'Saved' }
        life?.own(() => void (verdict.say = 'Already saved'))
        return verdict
      },
    ]
    const { fake, front } = world({ voice, home: () => ({ id: 'home', view: () => text({ body: 'Home' }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect(front()).toBe('Already saved')
  })

  it('says what an agent that handled the words on another screen says, also when it put the words into its answer in the moment after it gave it', async () => {
    let answer: (verdict: { kind: 'handled'; say?: string }) => void = () => {}
    const made: { router?: Router } = {}
    const { voice } = hearing('save it')
    voice.agents = [
      () => {
        made.router?.open({ id: 'result', view: () => text({ body: 'Result' }) })
        return new Promise(done => (answer = done))
      },
    ]
    const { fake, front, router } = world({ voice })
    made.router = router
    await settle()
    await say(fake)
    await settle()
    const verdict: { kind: 'handled'; say?: string } = { kind: 'handled' }
    answer(verdict)
    queueMicrotask(() => void (verdict.say = 'Saved'))
    await settle(100)
    expect([fake.lines()[0], front()]).toEqual(['Result', 'Saved'])
  })

  it('says nothing for an agent that handled the words on another screen and took its answer back in the moment after it gave it', async () => {
    let answer: (verdict: { kind: 'handled'; say?: string }) => void = () => {}
    const made: { router?: Router } = {}
    const { voice } = hearing('save it')
    voice.agents = [
      () => {
        made.router?.open({ id: 'result', view: () => text({ body: 'Result' }) })
        return new Promise(done => (answer = done))
      },
    ]
    const { fake, front, router } = world({ voice })
    made.router = router
    await settle()
    await say(fake)
    await settle()
    const verdict: { kind: 'handled'; say?: string } = { kind: 'handled', say: 'Saved' }
    answer(verdict)
    queueMicrotask(() => void Object.assign(verdict, { kind: 'none' }))
    await settle(100)
    expect([fake.lines()[0], front()]).toEqual(['Result', ''])
  })

  it('says what an agent that handled the words has to say when it only says so as the turn ends, in what it left behind', async () => {
    const { voice } = hearing('do it', 'do it')
    voice.agents = [
      ({ life }) => {
        const verdict: { kind: 'handled'; say?: string } = { kind: 'handled' }
        life?.own(() => void (verdict.say = 'Saved'))
        return verdict
      },
    ]
    const { fake, front } = world({ voice, home: () => ({ id: 'home', view: () => text({ body: 'Home' }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect(front()).toBe('Saved')
  })

  it('shows what was said before it reads the action an answer names, so a notice the app shows at that read is not written over', async () => {
    const made: { shell?: Shell } = {}
    const { voice } = hearing('do it', 'do it')
    voice.agents = [
      () => ({
        kind: 'sure' as const,
        get action() {
          made.shell?.notice('Saved')
          return 'refresh'
        },
      }),
    ]
    const { fake, front, ran, shell } = world({ voice })
    made.shell = shell
    await settle()
    await say(fake)
    await settle(100)
    expect([ran, front()]).toEqual([['refresh'], 'Saved'])
  })

  it.each([
    [
      'what kind it is',
      (holds: () => void) => {
        let reads = 0
        return {
          get kind() {
            if (++reads === 3) holds()
            return 'sure' as const
          },
          action: 'refresh',
        }
      },
    ],
    [
      'the action it names',
      (holds: () => void) => ({
        kind: 'sure' as const,
        get action() {
          holds()
          return 'refresh'
        },
      }),
    ],
  ])(
    'shows and runs nothing more of a turn when a new hold began as %s was read, once what the agent left behind had run: the glasses say that they listen',
    async (_what, answer) => {
      const made: { fake?: ReturnType<typeof fakeBridge> } = {}
      let held = false
      const { voice } = hearing('do it', 'do it')
      voice.agents = [() => answer(() => void (held || ((held = true), made.fake?.hold())))]
      const { fake, front, ran, shell } = world({ voice })
      made.fake = fake
      await settle()
      await say(fake)
      await settle(100)
      expect([held, shell.busy, ran, front().split(' ')[0]]).toEqual([true, true, [], 'Listening'])
    },
  )

  it('says what an agent answers once what it left behind has made its answer a handled one with words', async () => {
    const did: string[] = []
    const preview = action({ id: 'preview', say: 'Preview', risk: 'safe', run: () => void did.push('preview') })
    const { voice } = hearing('do it', 'do it')
    voice.agents = [
      ({ life }) => {
        const verdict = { kind: 'sure' as const, action: 'preview' }
        life?.own(() => void Object.assign(verdict, { kind: 'handled', say: 'Saved' }))
        return verdict
      },
    ]
    const { fake, front } = world({ voice, home: () => ({ id: 'home', actions: () => [preview], view: () => text({ body: 'Home' }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([did, front()]).toEqual([[], 'Saved'])
  })

  it("reads the kind of an agent's answer three times and no more: as the answer comes, as the turn takes it up, and once what the agent left behind has run", async () => {
    const did: string[] = []
    const read: string[] = []
    const preview = action({ id: 'preview', say: 'Preview', risk: 'safe', run: () => void did.push('preview') })
    const { voice } = hearing('do it', 'do it')
    voice.agents = [
      ({ life }) => {
        life?.own(() => void read.push('left behind'))
        return {
          get kind() {
            read.push('kind')
            return 'sure' as const
          },
          action: 'preview',
        }
      },
    ]
    const { fake } = world({ voice, home: () => ({ id: 'home', actions: () => [preview], view: () => text({ body: 'Home' }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([read, did]).toEqual([['kind', 'kind', 'left behind', 'kind'], ['preview']])
  })

  it('calls a turn off at a change of screen while only the model is at work on it', async () => {
    const { voice } = hearing('something else entirely')
    voice.model = { choose: () => new Promise(() => {}) }
    const { fake, front, router, shell } = world({ voice })
    await settle()
    await say(fake)
    const before = shell.busy
    router.open({ id: 'other', view: () => text({ body: 'Other' }) })
    await settle()
    expect([before, shell.busy, front()]).toEqual([true, false, ''])
  })

  it('draws the screen that was opened, and tells the listeners after it, also when what a turn left behind throws as it is called off', async () => {
    const { fake, life, router } = world({
      voice: {
        transcribe: (_audio, turn) => {
          turn?.own(() => {
            throw new Error('cleanup failed')
          })
          return new Promise<string>(() => {})
        },
      },
    })
    const told: string[] = []
    router.onChange(current => void told.push(current.id))
    await settle()
    await say(fake)
    const reported = vi.fn()
    vi.stubGlobal('reportError', reported)
    expect(() => router.open({ id: 'other', view: () => text({ body: 'Other' }) })).not.toThrow()
    expect(reported.mock.calls.map(([error]) => String(error))).toEqual([TURN_END])
    await settle()
    expect(told).toEqual(['other'])
    expect(fake.lines()).toContain('Other')
    life.end()
  })

  it('goes back when asked to', async () => {
    const { fake, router } = world({ voice: hearing('open cy', 'go back').voice })
    await settle()
    await say(fake)
    expect(router.depth).toBe(2)
    await say(fake)
    expect(router.depth).toBe(1)
  })

  it('E9: scrolls a text when asked to, a screenful at a time', async () => {
    const { fake } = world({ voice: hearing('open cy', 'scroll down', 'scroll up').voice })
    const body = () =>
      fake
        .boxes()
        .find(box => box.name === 'body')!
        .text.split('\n')[0]
    await settle()
    await say(fake)
    await settle(2_000)
    expect(body()).toBe('Line 0')
    await say(fake)
    await settle(2_000)
    expect(body()).toBe('Line 8')
    await say(fake)
    await settle(2_000)
    expect(body()).toBe('Line 0')
  })

  it('E9: moves the cursor of a list when asked to, and chooses the row it is on', async () => {
    const { fake, cursor, ran } = world({ voice: hearing('move down', 'move down', 'move up', 'choose this one').voice })
    await settle()
    await say(fake)
    await say(fake)
    expect(cursor()).toBe('Cy')
    await say(fake)
    expect(cursor()).toBe('Ben')
    await say(fake)
    expect(ran).toEqual(['open Ben'])
  })

  it('runs the row under the cursor when the model split its vote between that row by name and "Choose this one"', async () => {
    const voice: VoiceOptions = {
      ...hearing('ana').voice,
      model: {
        choose: async question => {
          const id = (say: string) => question.options.find(option => option.say === say)!.id
          return { [id('Choose this one')]: 0.5, [id('Open: Ana')]: 0.5 }
        },
      },
    }
    const { fake, ran } = world({ voice })
    await settle()
    await say(fake)
    expect(ran).toEqual(['open Ana'])
    expect(fake.lines()[0]).toMatch(/^Ana\b/)
  })

  it('runs the row under the cursor when the model split its vote between that row by name and "Choose this one", also when the app makes the action anew for its screen and for its list', async () => {
    const went: string[] = []
    const makeOpen = () =>
      action({
        id: 'open',
        say: 'Open',
        risk: 'safe',
        targets: () => [{ id: 'soup', say: 'Soup', value: 'soup' }],
        run: to => void went.push(to),
      })
    const voice: VoiceOptions = {
      ...hearing('soup').voice,
      model: {
        choose: async question => {
          const id = (say: string) => question.options.find(option => option.say === say)!.id
          return { [id('Choose this one')]: 0.5, [id('Open: Soup')]: 0.5 }
        },
      },
    }
    const { fake } = world({
      voice,
      home: () => ({ id: 'recipes', actions: () => [makeOpen()], view: () => list({ title: 'Recipes', action: makeOpen() }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect(went).toEqual(['soup'])
  })

  it('asks first as the row on show says when "choose this one" is said, though the screen offers another action of the same name that asks nothing: the two are not one choice', async () => {
    const did: string[] = []
    const rows = (risk?: 'confirm') => () => [{ id: 'old', say: 'Old notes', value: 'old', ...(risk ? { risk } : {}) }]
    const careful = action({ id: 'clear', say: 'Clear', risk: 'safe', targets: rows('confirm'), run: to => void did.push(`careful ${to}`) })
    const quick = action({ id: 'clear', say: 'Clear', risk: 'safe', targets: rows(), run: to => void did.push(`quick ${to}`) })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          const chosen = question.options.find(option => option.say === 'Choose this one')
          return chosen ? { [chosen.id]: 1 } : {}
        },
      },
    }
    const { fake, front } = world({
      voice,
      home: () => ({ id: 'notes', actions: () => [quick], view: () => list({ title: 'Notes', action: careful }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect([did, front().includes('Tap to confirm')]).toEqual([[], true])
  })

  it('runs the row on show when "choose this one" is said, though the screen offers another action of the same name whose row of that id says something else: the two are not one choice', async () => {
    const did: string[] = []
    const shown = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'a', say: 'Soup', value: 'soup' }],
      run: to => void did.push(`shown ${to}`),
    })
    const other = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'a', say: 'Salad', value: 'salad' }],
      run: to => void did.push(`other ${to}`),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          const chosen = question.options.find(option => option.say === 'Choose this one')
          return chosen ? { [chosen.id]: 1 } : {}
        },
      },
    }
    const { fake } = world({
      voice,
      home: () => ({ id: 'menu', actions: () => [other], view: () => list({ title: 'Menu', action: shown }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect(did).toEqual(['shown soup'])
  })

  it('counts "choose this one" with a rolling item of the row under the cursor, when the list is of an action the screen does not offer by itself', async () => {
    const voice: VoiceOptions = {
      ...hearing('ana').voice,
      model: {
        choose: async question => {
          const choose = question.options.find(option => option.say === 'Choose this one')
          const rolled = question.options.find(option => option.action === 'open' && option.target === 'ana')
          return choose && rolled ? { [choose.id]: 0.5, [rolled.id]: 0.5 } : {}
        },
      },
    }
    const { fake, ran } = world({ voice, home: ({ open }) => ({ id: 'people', view: () => list({ title: 'People', action: open }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect(ran).toEqual(['open Ana'])
  })

  it('runs the action that can be reached when a candidate is tapped on the list of candidates, though "choose this one" was told as that row on the screen before and the app has put another action in its place since', async () => {
    const did: string[] = []
    const rows = () => ['Ana', 'Ben'].map(name => ({ id: name.toLowerCase(), say: name, value: name }))
    const first = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: name => void did.push(`first ${name}`) })
    const second = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: name => void did.push(`second ${name}`) })
    let offered = first
    const { fake } = world({
      voice: hearing('ana ben').voice,
      appActions: () => [offered],
      home: () => ({ id: 'people', view: () => list({ title: 'People', action: first }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    const which = fake.lines()[0]
    offered = second
    fake.tap()
    await settle(100)
    expect([which, did]).toEqual(['Which one?', ['second Ana']])
  })

  it('runs the action that was said by name on the row under the cursor, not the action of the list, when the two share only the row', async () => {
    const called: string[] = []
    const { fake, ran } = world({
      voice: hearing('call ana').voice,
      home: ({ open }) => ({
        id: 'people',
        actions: () => [
          open,
          action({
            id: 'call',
            say: 'Call',
            risk: 'safe',
            targets: () => names.map(name => ({ id: name.toLowerCase(), say: name, value: name })),
            run: name => void called.push(name),
          }),
        ],
        view: () => list({ title: 'People', action: open }),
      }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect([called, ran]).toEqual([['Ana'], []])
  })

  it('runs what an agent of the app names, as it can be reached then, when the model passed the words on: what "choose this one" was told as was for the model alone', async () => {
    const did: string[] = []
    let pass: (votes: Record<string, number>) => void = () => {}
    let passing = ''
    const rows = () => [{ id: 'soup', say: 'Soup', value: 'soup' }]
    const first = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`first ${to}`) })
    const second = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`second ${to}`) })
    let offered = first
    const voice: VoiceOptions = {
      transcribe: async () => 'the soup please',
      model: {
        choose: question =>
          new Promise(done => {
            passing = question.options.find(option => option.role === 'pass')?.id ?? ''
            pass = done
          }),
      },
      agents: [() => ({ kind: 'sure', action: 'open', target: 'soup' })],
    }
    const { fake } = world({
      voice,
      home: () => ({ id: 'recipes', actions: () => [offered], view: () => list({ title: 'Recipes', action: first }) }),
    })
    await settle()
    await say(fake)
    await settle()
    offered = second
    pass({ [passing]: 1 })
    await settle(100)
    expect(did).toEqual(['second soup'])
  })

  it('says why the row on show cannot run when "choose this one" is said, though the screen offers another action that says the same and is not blocked: a tap on the row would say so too', async () => {
    const did: string[] = []
    const rows = () => [{ id: 'soup', say: 'Soup', value: 'soup' }]
    const shut = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: rows,
      blocked: () => 'Kitchen closed',
      run: to => void did.push(`shut ${to}`),
    })
    const free = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`free ${to}`) })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          const chosen = question.options.find(option => option.say === 'Choose this one')
          return chosen ? { [chosen.id]: 1 } : {}
        },
      },
    }
    const { fake, front } = world({
      voice,
      home: () => ({ id: 'recipes', actions: () => [free], view: () => list({ title: 'Recipes', action: shut }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect([did, front()]).toEqual([[], 'Kitchen closed'])
  })

  it('runs the row on show when "choose this one" is said, as a tap would, though the app makes its action anew and has made another since the model was asked', async () => {
    const did: string[] = []
    let answer: (votes: Record<string, number>) => void = () => {}
    let choose = ''
    let made = 0
    const makeOpen = () => {
      const mine = ++made
      return action({
        id: 'open',
        say: 'Open',
        risk: 'safe',
        targets: () => [{ id: 'soup', say: 'Soup', value: 'soup' }],
        run: () => void did.push(`made ${mine}`),
      })
    }
    const shown = makeOpen()
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: question =>
          new Promise(done => {
            choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
            answer = done
          }),
      },
    }
    const { fake } = world({
      voice,
      home: () => ({ id: 'recipes', actions: () => [makeOpen()], view: () => list({ title: 'Recipes', action: shown }) }),
    })
    await settle()
    await say(fake)
    await settle()
    answer({ [choose]: 1 })
    await settle(100)
    expect(did).toEqual(['made 1'])
  })

  it('runs the other action when the model chose its row by name, though it shares its name and that row with the action of the list: the two rows say different things, so they are not one choice', async () => {
    const did: string[] = []
    const shown = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'a', say: 'Soup', value: 'soup' }],
      run: to => void did.push(`shown ${to}`),
    })
    const other = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'a', say: 'Salad', value: 'salad' }],
      run: to => void did.push(`other ${to}`),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'the salad',
      model: {
        choose: async question => {
          const named = question.options.find(option => option.say === 'Open: Salad')
          return named ? { [named.id]: 1 } : {}
        },
      },
    }
    const { fake } = world({
      voice,
      home: () => ({ id: 'menu', actions: () => [other], view: () => list({ title: 'Menu', action: shown }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect(did).toEqual(['other salad'])
  })

  it('lets the wearer turn the choice down at the question the row on show asks, when "choose this one" was said and the words can be handed on', async () => {
    const did: string[] = []
    const allow = action({
      id: 'allow',
      say: 'Allow',
      risk: 'voice',
      targets: () => [{ id: 'r1', say: 'Run the migration', value: 'r1' }],
      run: id => void did.push(`allow ${id}`),
    })
    const voice: VoiceOptions = {
      ...hearing('choose this one').voice,
      instead: 'Keep as a note',
      agents: [() => ({ kind: 'handled', say: 'Saved' })],
    }
    const { fake, front } = world({
      voice,
      home: () => ({ id: 'home', actions: () => [allow], view: () => list({ title: 'Allow', action: allow }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect([did, front()]).toEqual([[], 'Allow: Run the migration?\nTap to confirm\nSwipe: Keep as a note'])
  })

  it('runs no row when "choose this one" was said and reading the action of the list, to run the row on show, had the app open another screen', async () => {
    const made: { router?: Router } = {}
    const did: string[] = []
    let armed = false
    let answer: (votes: Record<string, number>) => void = () => {}
    let choose = ''
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'soup', say: 'Soup', value: 'soup' }],
      run: to => void did.push(to),
    })
    const view = list({ title: 'Recipes', action: open })
    Object.defineProperty(view, 'action', {
      get: () => {
        if (armed) {
          armed = false
          made.router?.open({ id: 'elsewhere', view: () => text({ body: 'Elsewhere' }) })
        }
        return open
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: question =>
          new Promise(done => {
            choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
            answer = done
          }),
      },
    }
    const { fake, router } = world({ voice, home: () => ({ id: 'recipes', actions: () => [open], view: () => view }) })
    made.router = router
    await settle()
    await say(fake)
    await settle()
    armed = true
    answer({ [choose]: 1 })
    await settle(100)
    expect([armed, did, fake.lines()[0]]).toEqual([false, [], 'Elsewhere'])
  })

  it.each([
    ['runs the row the model was asked about when it chose the row by its name', 'Open: Soup', false],
    ['asks first before the row the model was asked about when it chose "choose this one"', 'Choose this one', true],
  ])('%s, though the app has put another row under the cursor since, one it keeps to itself', async (_how, chosen, asks) => {
    const did: string[] = []
    let answer: (votes: Record<string, number>) => void = () => {}
    let vote = ''
    let rows = [
      { id: 'soup', say: 'Soup', value: 'soup' },
      { id: 'stock', say: 'Stock', value: 'stock', private: true },
    ]
    const open = action({ id: 'open', say: 'Open', risk: 'safe', targets: () => rows, run: to => void did.push(to) })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: question =>
          new Promise(done => {
            vote = question.options.find(option => option.say === chosen)?.id ?? ''
            answer = done
          }),
      },
    }
    const { fake, front, shell } = world({
      voice,
      home: () => ({ id: 'recipes', actions: () => [open], view: () => list({ title: 'Recipes', action: open }) }),
    })
    await settle()
    await say(fake)
    await settle()
    rows = [rows[1], rows[0]]
    shell.redraw()
    await settle()
    answer({ [vote]: 1 })
    await settle(100)
    expect([did, front().includes('Tap to confirm')]).toEqual([asks ? [] : ['soup'], asks])
    fake.tap()
    await settle()
    expect(did).toEqual(['soup'])
  })

  it('runs nothing when "choose this one" was said and a new hold began as the action of the list was read to run the row on show', async () => {
    const made: { fake?: ReturnType<typeof fakeBridge> } = {}
    const did: string[] = []
    let armed = false
    let answer: (votes: Record<string, number>) => void = () => {}
    let choose = ''
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'soup', say: 'Soup', value: 'soup' }],
      run: to => void did.push(to),
    })
    const view = list({ title: 'Recipes', action: open })
    Object.defineProperty(view, 'action', {
      get: () => {
        if (armed) {
          armed = false
          made.fake?.hold()
        }
        return open
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: question =>
          new Promise(done => {
            choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
            answer = done
          }),
      },
    }
    const { fake } = world({ voice, home: () => ({ id: 'recipes', actions: () => [open], view: () => view }) })
    made.fake = fake
    await settle()
    await say(fake)
    await settle()
    armed = true
    answer({ [choose]: 1 })
    await settle(100)
    expect([armed, did]).toEqual([false, []])
  })

  it('runs the action the model chose by name, the one with the other hint, when the list is of an action that says the same: with hints that differ the two are not one choice', async () => {
    const did: string[] = []
    const rows = () => [{ id: 'report', say: 'Report', value: 'report' }]
    const draft = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      hint: 'Open the draft',
      targets: rows,
      run: () => void did.push('draft'),
    })
    const published = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      hint: 'Open the published copy',
      targets: rows,
      run: () => void did.push('published'),
    })
    let asked: Array<{ say: string; same?: string }> = []
    const voice: VoiceOptions = {
      transcribe: async () => 'the published one',
      model: {
        choose: async question => {
          asked = question.options
          const named = question.options.find(option => option.context === 'Open the published copy')
          return named ? { [named.id]: 1 } : {}
        },
      },
    }
    const { fake } = world({
      voice,
      home: () => ({ id: 'reports', actions: () => [published], view: () => list({ title: 'Reports', action: draft }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect([did, asked.filter(option => option.say === 'Choose this one').map(option => option.same)]).toEqual([['published'], [undefined]])
  })

  it('asks first as the action the model chose by name says, though the list is of an action that says the same and asks nothing: what was named is what runs', async () => {
    const did: string[] = []
    const rows = (risk?: 'confirm') => () => [{ id: 'old', say: 'Old notes', value: 'old', ...(risk ? { risk } : {}) }]
    const careful = action({ id: 'clear', say: 'Clear', risk: 'safe', targets: rows('confirm'), run: to => void did.push(`careful ${to}`) })
    const quick = action({ id: 'clear', say: 'Clear', risk: 'safe', targets: rows(), run: to => void did.push(`quick ${to}`) })
    const voice: VoiceOptions = {
      transcribe: async () => 'clear the old notes',
      model: {
        choose: async question => {
          const named = question.options.find(option => option.say === 'Clear: Old notes')
          return named ? { [named.id]: 1 } : {}
        },
      },
    }
    const { fake, front } = world({
      voice,
      home: () => ({ id: 'notes', actions: () => [careful], view: () => list({ title: 'Notes', action: quick }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect([did, front().includes('Tap to confirm')]).toEqual([[], true])
  })

  it('runs the row on show when the model gave "choose this one" and the row by name the same vote: a vote that needed both runs what both were for, as a tap on that row would', async () => {
    const did: string[] = []
    let made = 0
    const makeOpen = () => {
      const mine = ++made
      return action({
        id: 'open',
        say: 'Open',
        risk: 'safe',
        targets: () => [{ id: 'soup', say: 'Soup', value: 'soup' }],
        run: () => void did.push(`made ${mine}`),
      })
    }
    const shown = makeOpen()
    const voice: VoiceOptions = {
      transcribe: async () => 'soup',
      model: {
        choose: async question => {
          const id = (say: string) => question.options.find(option => option.say === say)!.id
          return { [id('Choose this one')]: 0.5, [id('Open: Soup')]: 0.5 }
        },
      },
    }
    const { fake } = world({
      voice,
      home: () => ({ id: 'recipes', actions: () => [makeOpen()], view: () => list({ title: 'Recipes', action: shown }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect(did).toEqual(['made 1'])
  })

  it.each([
    ['the row on show asks first', { shownRow: 'confirm' }],
    ['the action of the list asks first', { shown: 'confirm' }],
    ['the row by name asks first', { namedRow: 'confirm' }],
    ['the action that can be reached asks first', { named: 'confirm' }],
  ] as const)(
    'does not count "choose this one" with the row by name when %s and the other does not: a vote split between the two is not sure of either, so nothing runs',
    async (_which, risks: { shownRow?: 'confirm'; shown?: 'confirm'; namedRow?: 'confirm'; named?: 'confirm' }) => {
      const did: string[] = []
      const rows = (risk?: 'confirm') => () => [{ id: 'old', say: 'Old notes', value: 'old', ...(risk ? { risk } : {}) }]
      const shown = action({
        id: 'clear',
        say: 'Clear',
        targets: rows(risks.shownRow),
        risk: risks.shown ?? 'safe',
        run: to => void did.push(`shown ${to}`),
      })
      const named = action({
        id: 'clear',
        say: 'Clear',
        targets: rows(risks.namedRow),
        risk: risks.named ?? 'safe',
        run: to => void did.push(`named ${to}`),
      })
      let asked: Array<{ say: string; same?: string }> = []
      const voice: VoiceOptions = {
        transcribe: async () => 'clear that',
        model: {
          choose: async question => {
            asked = question.options
            const id = (say: string) => question.options.find(option => option.say === say)!.id
            return { [id('Choose this one')]: 0.5, [id('Clear: Old notes')]: 0.5 }
          },
        },
      }
      const { fake, front } = world({
        voice,
        home: () => ({ id: 'notes', actions: () => [named], view: () => list({ title: 'Notes', action: shown }) }),
      })
      await settle()
      await say(fake)
      await settle(100)
      expect([
        did,
        front().includes('Tap to confirm'),
        asked.filter(option => option.say === 'Choose this one').map(option => option.same),
      ]).toEqual([[], false, [undefined]])
    },
  )

  it('does not count "choose this one" with the row by name when that row says something else than the row on show, though it has its id: a vote split between the two runs neither', async () => {
    const did: string[] = []
    const shown = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'a', say: 'Soup', value: 'soup' }],
      run: to => void did.push(`shown ${to}`),
    })
    const other = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'a', say: 'Salad', value: 'salad' }],
      run: to => void did.push(`other ${to}`),
    })
    let asked: Array<{ say: string; same?: string }> = []
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          asked = question.options
          const id = (say: string) => question.options.find(option => option.say === say)!.id
          return { [id('Choose this one')]: 0.5, [id('Open: Salad')]: 0.5 }
        },
      },
    }
    const { fake } = world({
      voice,
      home: () => ({ id: 'menu', actions: () => [other], view: () => list({ title: 'Menu', action: shown }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect([did, asked.filter(option => option.say === 'Choose this one').map(option => option.same)]).toEqual([[], [undefined]])
  })

  it('does not count "choose this one" with the row by name when the action that can be reached has another label than the action of the list, though it has its name: a vote split between the two runs neither', async () => {
    const did: string[] = []
    const rows = () => [{ id: 'soup', say: 'Soup', value: 'soup' }]
    const shown = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`shown ${to}`) })
    const other = action({ id: 'open', say: 'Share', risk: 'safe', targets: rows, run: to => void did.push(`other ${to}`) })
    let asked: Array<{ say: string; same?: string }> = []
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          asked = question.options
          const id = (say: string) => question.options.find(option => option.say === say)!.id
          return { [id('Choose this one')]: 0.5, [id('Share: Soup')]: 0.5 }
        },
      },
    }
    const { fake } = world({
      voice,
      home: () => ({ id: 'menu', actions: () => [other], view: () => list({ title: 'Menu', action: shown }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect([did, asked.filter(option => option.say === 'Choose this one').map(option => option.same)]).toEqual([[], [undefined]])
  })

  it('does not count "choose this one" with a rolling item of another action, though it has the names of the row on show: the model is told the item in its own words, so a vote split between the two runs neither', async () => {
    const did: string[] = []
    const rows = () => [{ id: 'report', say: 'Report', value: 'report' }]
    const draft = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: () => void did.push('draft') })
    const published = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: () => void did.push('published') })
    let asked: Array<{ say: string; same?: string }> = []
    const voice: VoiceOptions = {
      transcribe: async () => 'the report',
      model: {
        choose: async question => {
          asked = question.options
          const choose = question.options.find(option => option.say === 'Choose this one')!
          const rolled = question.options.find(option => option.context === 'Published copy')!
          return { [rolled.id]: 0.4, [choose.id]: 0.35 }
        },
      },
    }
    const { fake, rolling } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: draft }) }) })
    rolling.add(published, 'report', 'Published copy')
    await settle()
    await say(fake)
    await settle(100)
    expect([did, asked.filter(option => option.say === 'Choose this one').map(option => option.same)]).toEqual([[], [undefined]])
  })

  it('does not count "choose this one" with a rolling item, when the action that can be reached by the name of the row keeps that row to itself: the model is told the item, not that row, so a vote split between the two runs neither', async () => {
    const did: string[] = []
    const rows = (kept: boolean) => () => [{ id: 'report', say: 'Report', value: 'report', ...(kept ? { private: true } : {}) }]
    const draft = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows(false), run: () => void did.push('draft') })
    const keeping = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows(true), run: () => void did.push('keeping') })
    const published = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows(false), run: () => void did.push('published') })
    let asked: Array<{ say: string; same?: string }> = []
    const voice: VoiceOptions = {
      transcribe: async () => 'the report',
      model: {
        choose: async question => {
          asked = question.options
          const choose = question.options.find(option => option.say === 'Choose this one')!
          const rolled = question.options.find(option => option.context === 'Published copy')!
          return { [rolled.id]: 0.4, [choose.id]: 0.35 }
        },
      },
    }
    const { fake, rolling } = world({
      voice,
      home: () => ({ id: 'reports', actions: () => [keeping], view: () => list({ title: 'Reports', action: draft }) }),
    })
    rolling.add(published, 'report', 'Published copy')
    await settle()
    await say(fake)
    await settle(100)
    expect([did, asked.filter(option => option.say === 'Choose this one').map(option => option.same)]).toEqual([[], [undefined]])
  })

  it.each([
    ['kept the row on show to itself', 'kept'],
    ['dropped the row on show', 'gone'],
  ] as const)(
    'does not count "choose this one" with a rolling item of another action, when the action of the list has %s since it was drawn: the model is told the item, not that row',
    async (_what, how) => {
      const did: string[] = []
      let now: 'there' | 'kept' | 'gone' = 'there'
      const rows = () => (now === 'gone' ? [] : [{ id: 'report', say: 'Report', value: 'report', private: now === 'kept' }])
      const draft = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: () => void did.push('draft') })
      const published = action({
        id: 'open',
        say: 'Open',
        risk: 'safe',
        targets: () => [{ id: 'report', say: 'Report', value: 'report' }],
        run: () => void did.push('published'),
      })
      let asked: Array<{ say: string; same?: string }> = []
      const voice: VoiceOptions = {
        transcribe: async () => 'the report',
        model: {
          choose: async question => {
            asked = question.options
            const choose = question.options.find(option => option.say === 'Choose this one')!
            const rolled = question.options.find(option => option.context === 'Published copy')!
            return { [rolled.id]: 0.4, [choose.id]: 0.35 }
          },
        },
      }
      const { fake, rolling } = world({
        voice,
        home: () => ({ id: 'reports', actions: () => [draft], view: () => list({ title: 'Reports', action: draft }) }),
      })
      rolling.add(published, 'report', 'Published copy')
      await settle()
      now = how
      await say(fake)
      await settle(100)
      expect([did, asked.filter(option => option.say === 'Choose this one').map(option => option.same)]).toEqual([[], [undefined]])
    },
  )

  it('runs the row on show when an agent of the app is itself a navigator and its model chose "choose this one": a navigator of the app tells the shell which row was meant, as the shell\'s own does', async () => {
    const did: string[] = []
    const rows = () => [{ id: 'stock', say: 'Stock', value: 'stock' }]
    const shown = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`shown ${to}`) })
    const reached = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`reached ${to}`) })
    const voting = (role: 'pass' | undefined, say?: string) => ({
      choose: async (question: { options: Array<{ id: string; say: string; role?: string }> }) => {
        const chosen = question.options.find(option => (role ? option.role === role : option.say === say))
        return chosen ? { [chosen.id]: 1 } : {}
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: voting('pass'),
      agents: [navigator(voting(undefined, 'Choose this one'))],
    }
    const { fake } = world({
      voice,
      home: () => ({ id: 'pantry', actions: () => [reached], view: () => list({ title: 'Pantry', action: shown }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect(did).toEqual(['shown stock'])
  })

  it('asks first before the row the model was asked about when "choose this one" was chosen and reading the name of the action of the list, to see that it is still that row, had the app put its rows in another order and draw again', async () => {
    const made: { shell?: Shell } = {}
    const did: string[] = []
    let armed = false
    let answer: (votes: Record<string, number>) => void = () => {}
    let choose = ''
    let rows = [
      { id: 'soup', say: 'Soup', value: 'soup' },
      { id: 'stock', say: 'Stock', value: 'stock' },
    ]
    const shown = action({ id: 'open', say: 'Open', risk: 'safe', targets: () => rows, run: to => void did.push(`shown ${to}`) })
    const reached = action({ id: 'open', say: 'Open', risk: 'safe', targets: () => rows, run: to => void did.push(`reached ${to}`) })
    Object.defineProperty(shown, 'id', {
      get: () => {
        if (armed) {
          armed = false
          rows = [rows[1], rows[0]]
          made.shell?.redraw()
        }
        return 'open'
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: question =>
          new Promise(done => {
            choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
            answer = done
          }),
      },
    }
    const { fake, front, shell } = world({
      voice,
      home: () => ({ id: 'recipes', actions: () => [reached], view: () => list({ title: 'Recipes', action: shown }) }),
    })
    made.shell = shell
    await settle()
    await say(fake)
    await settle()
    armed = true
    answer({ [choose]: 1 })
    await settle(100)
    expect([armed, did, front()]).toEqual([false, [], 'Open: Soup?\nTap to confirm'])
    fake.tap()
    await settle()
    expect(did).toEqual(['shown soup'])
  })

  it('asks first before the row the model was asked about when "choose this one" was chosen and reading the action of the list, to run the row on show, had the app put another action in its place and draw again', async () => {
    const made: { shell?: Shell } = {}
    const did: string[] = []
    let armed = false
    let answer: (votes: Record<string, number>) => void = () => {}
    let choose = ''
    const rows = (risk?: 'confirm') => () => [{ id: 'old', say: 'Old notes', value: 'old', ...(risk ? { risk } : {}) }]
    const quick = action({ id: 'clear', say: 'Clear', risk: 'safe', targets: rows(), run: to => void did.push(`quick ${to}`) })
    const careful = action({ id: 'clear', say: 'Clear', risk: 'safe', targets: rows('confirm'), run: to => void did.push(`careful ${to}`) })
    let now = quick
    const view = list({ title: 'Notes', action: quick })
    Object.defineProperty(view, 'action', {
      get: () => {
        if (!armed) return now
        armed = false
        now = careful
        made.shell?.redraw()
        return quick
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: question =>
          new Promise(done => {
            choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
            answer = done
          }),
      },
    }
    const { fake, front, shell } = world({ voice, home: () => ({ id: 'notes', actions: () => [now], view: () => view }) })
    made.shell = shell
    await settle()
    await say(fake)
    await settle()
    armed = true
    answer({ [choose]: 1 })
    await settle(100)
    expect([armed, did, front().includes('Tap to confirm')]).toEqual([false, [], true])
    fake.tap()
    await settle()
    expect(did).toEqual(['quick old'])
  })

  it('asks first before the row on show when the vote was split between "choose this one" and the row by name, and the row on show asks first by now, though it did not when the list was drawn and nothing of what it shows has changed', async () => {
    const did: string[] = []
    let risk: 'confirm' | undefined
    const shown = action({
      id: 'clear',
      say: 'Clear',
      risk: 'safe',
      targets: () => [{ id: 'old', say: 'Old notes', value: 'old', ...(risk ? { risk } : {}) }],
      run: to => void did.push(`shown ${to}`),
    })
    const named = action({
      id: 'clear',
      say: 'Clear',
      risk: 'safe',
      targets: () => [{ id: 'old', say: 'Old notes', value: 'old' }],
      run: to => void did.push(`named ${to}`),
    })
    let asked: Array<{ say: string; same?: string }> = []
    const voice: VoiceOptions = {
      transcribe: async () => 'clear that',
      model: {
        choose: async question => {
          asked = question.options
          const id = (say: string) => question.options.find(option => option.say === say)!.id
          return { [id('Choose this one')]: 0.5, [id('Clear: Old notes')]: 0.5 }
        },
      },
    }
    const { fake, front } = world({
      voice,
      home: () => ({ id: 'notes', actions: () => [named], view: () => list({ title: 'Notes', action: shown }) }),
    })
    await settle()
    risk = 'confirm'
    await say(fake)
    await settle(100)
    expect([did, front(), asked.filter(option => option.say === 'Choose this one').map(option => option.same === undefined)]).toEqual([
      [],
      'Clear: Old notes?\nTap to confirm',
      [false],
    ])
  })

  it.each([
    ['keeps the row on show to itself', 'kept'],
    ['has the row on show no more', 'gone'],
  ] as const)(
    'E22: does not count "choose this one" with the row by name when the action of the list %s by now, though it showed it when the list was drawn: a vote split between the two is sure of neither, and the wearer is asked which one',
    async (_what, how) => {
      const did: string[] = []
      let now: 'there' | 'kept' | 'gone' = 'there'
      const shown = action({
        id: 'clear',
        say: 'Clear',
        risk: 'safe',
        targets: () => (now === 'gone' ? [] : [{ id: 'old', say: 'Old notes', value: 'old', private: now === 'kept' }]),
        run: to => void did.push(`shown ${to}`),
      })
      const named = action({
        id: 'clear',
        say: 'Clear',
        risk: 'safe',
        targets: () => [{ id: 'old', say: 'Old notes', value: 'old' }],
        run: to => void did.push(`named ${to}`),
      })
      let asked: Array<{ say: string; same?: string }> = []
      const voice: VoiceOptions = {
        transcribe: async () => 'clear that',
        model: {
          choose: async question => {
            asked = question.options
            const id = (say: string) => question.options.find(option => option.say === say)!.id
            return { [id('Choose this one')]: 0.5, [id('Clear: Old notes')]: 0.5 }
          },
        },
      }
      const { fake, front } = world({
        voice,
        home: () => ({ id: 'notes', actions: () => [named], view: () => list({ title: 'Notes', action: shown }) }),
      })
      await settle()
      now = how
      await say(fake)
      await settle(100)
      expect([
        did,
        front(),
        fake.lines().slice(0, 3),
        asked.filter(option => option.say === 'Choose this one').map(option => option.same === undefined),
      ]).toEqual([[], '', ['Which one?', '> Choose this one', 'Clear: Old notes'], [true]])
    },
  )

  it('counts "choose this one" with the row by name when the one action of both asks first by now, though it did not when the list was drawn: a vote split between the two asks before that row, as on `main`', async () => {
    const did: string[] = []
    let risk: 'confirm' | undefined
    const clear = action({
      id: 'clear',
      say: 'Clear',
      risk: 'safe',
      targets: () => [{ id: 'old', say: 'Old notes', value: 'old', ...(risk ? { risk } : {}) }],
      run: to => void did.push(to),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'clear that',
      model: {
        choose: async question => {
          const id = (say: string) => question.options.find(option => option.say === say)!.id
          return { [id('Clear: Old notes')]: 0.4, [id('Choose this one')]: 0.35 }
        },
      },
    }
    const { fake, front } = world({
      voice,
      home: () => ({ id: 'notes', actions: () => [clear], view: () => list({ title: 'Notes', action: clear }) }),
    })
    await settle()
    risk = 'confirm'
    await say(fake)
    await settle(100)
    expect([did, front()]).toEqual([[], 'Clear: Old notes?\nTap to confirm'])
  })

  it('does not count "choose this one" with a rolling item of another action, when the action of the list did not have the row at the moment the model was told the options and has it again right after: what is one choice is seen from the options the model was told', async () => {
    const did: string[] = []
    let hiding = false
    const draft = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => {
        if (hiding) {
          hiding = false
          return []
        }
        return [{ id: 'report', say: 'Report', value: 'report' }]
      },
      run: () => void did.push('draft'),
    })
    const published = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'report', say: 'Report', value: 'report' }],
      run: () => void did.push('published'),
    })
    let asked: Array<{ say: string; same?: string }> = []
    const voice: VoiceOptions = {
      transcribe: async () => ((hiding = true), 'the report'),
      model: {
        choose: async question => {
          asked = question.options
          const choose = question.options.find(option => option.say === 'Choose this one')!
          const rolled = question.options.find(option => option.context === 'Published copy')!
          return { [rolled.id]: 0.4, [choose.id]: 0.35 }
        },
      },
    }
    const { fake, rolling } = world({
      voice,
      home: () => ({ id: 'reports', actions: () => [draft], view: () => list({ title: 'Reports', action: draft }) }),
    })
    rolling.add(published, 'report', 'Published copy')
    await settle()
    await say(fake)
    await settle(100)
    expect([hiding, did, asked.filter(option => option.say === 'Choose this one').map(option => option.same)]).toEqual([
      false,
      [],
      [undefined],
    ])
  })

  it('does not count "choose this one" with a rolling item of another action, also when that item says and hints just what the row on show would: an item is one choice with it only when it is of the very action of the list', async () => {
    const did: string[] = []
    const rows = () => [{ id: 'report', say: 'Report', value: 'report' }]
    const draft = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: () => void did.push('draft') })
    const published = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: () => void did.push('published') })
    let asked: Array<{ say: string; same?: string }> = []
    const voice: VoiceOptions = {
      transcribe: async () => 'the report',
      model: {
        choose: async question => {
          asked = question.options
          const id = (say: string) => question.options.find(option => option.say === say)!.id
          return { [id('Open: Report')]: 0.4, [id('Choose this one')]: 0.35 }
        },
      },
    }
    const { fake, rolling } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: draft }) }) })
    rolling.add(published, 'report')
    await settle()
    await say(fake)
    await settle(100)
    expect([did, asked.filter(option => option.say === 'Choose this one').map(option => option.same)]).toEqual([[], [undefined]])
  })

  it('does not count "choose this one" with the rolling item the model was told, when the app put an item of the action of the list in its place as the shell read what "choose this one" stands for', async () => {
    const made: { rolling?: Rolling } = {}
    const did: string[] = []
    let armed = false
    const rows = () => [{ id: 'report', say: 'Report', value: 'report' }]
    const draft = action({ id: 'open', say: 'Open draft', risk: 'safe', targets: rows, run: () => void did.push('draft') })
    const published = action({ id: 'open', say: 'Open published copy', risk: 'safe', targets: rows, run: () => void did.push('published') })
    const view = list({ title: 'Reports', action: draft })
    Object.defineProperty(view, 'action', {
      get: () => {
        if (armed) {
          armed = false
          made.rolling?.add(draft, 'report', 'Draft')
        }
        return draft
      },
    })
    let asked: Array<{ say: string; same?: string }> = []
    const voice: VoiceOptions = {
      transcribe: async () => ((armed = true), 'the report'),
      model: {
        choose: async question => {
          asked = question.options
          const choose = question.options.find(option => option.say === 'Choose this one')!
          const named = question.options.find(option => option.context === 'Published copy')!
          made.rolling?.add(published, 'report', 'Published copy')
          return { [choose.id]: 0.35, [named.id]: 0.4 }
        },
      },
    }
    const { fake, rolling } = world({ voice, home: () => ({ id: 'reports', view: () => view }) })
    made.rolling = rolling
    rolling.add(published, 'report', 'Published copy')
    await settle()
    await say(fake)
    await settle(100)
    expect([armed, did, asked.filter(option => option.say === 'Choose this one').map(option => option.same)]).toEqual([
      false,
      [],
      [undefined],
    ])
  })

  it('counts "choose this one" with a rolling item of the very action of the list, also when an action of that name can be reached that keeps the row to itself: a vote that needed both runs the row on show', async () => {
    const did: string[] = []
    const rows = (kept: boolean) => () => [{ id: 'report', say: 'Report', value: 'report', ...(kept ? { private: true } : {}) }]
    const draft = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows(false), run: () => void did.push('draft') })
    const keeping = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows(true), run: () => void did.push('keeping') })
    let asked: Array<{ say: string; same?: string }> = []
    const voice: VoiceOptions = {
      transcribe: async () => 'the report',
      model: {
        choose: async question => {
          asked = question.options
          const choose = question.options.find(option => option.say === 'Choose this one')!
          const rolled = question.options.find(option => option.context === 'Draft')!
          return { [rolled.id]: 0.4, [choose.id]: 0.35 }
        },
      },
    }
    const { fake, rolling } = world({
      voice,
      home: () => ({ id: 'reports', actions: () => [keeping], view: () => list({ title: 'Reports', action: draft }) }),
    })
    rolling.add(draft, 'report', 'Draft')
    await settle()
    await say(fake)
    await settle(100)
    expect([did, asked.filter(option => option.say === 'Choose this one').map(option => option.same === undefined)]).toEqual([
      ['draft'],
      [false],
    ])
  })

  it('says why the row on show cannot run when the vote was split between "choose this one" and the row by name of an action that can run: a vote that needed both runs the row on show, as a tap on it would, and no action is asked whether it is blocked before one is chosen', async () => {
    const did: string[] = []
    const rows = () => [{ id: 'soup', say: 'Soup', value: 'soup' }]
    const shut = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: rows,
      blocked: () => 'Kitchen closed',
      run: to => void did.push(`shut ${to}`),
    })
    const free = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`free ${to}`) })
    let asked: Array<{ say: string; same?: string }> = []
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          asked = question.options
          const id = (say: string) => question.options.find(option => option.say === say)!.id
          return { [id('Choose this one')]: 0.5, [id('Open: Soup')]: 0.5 }
        },
      },
    }
    const { fake, front } = world({
      voice,
      home: () => ({ id: 'recipes', actions: () => [free], view: () => list({ title: 'Recipes', action: shut }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect([did, front(), asked.filter(option => option.say === 'Choose this one').map(option => option.same === undefined)]).toEqual([
      [],
      'Kitchen closed',
      [false],
    ])
  })

  it('asks first before the row the model was asked about when "choose this one" was counted with the row by name and another row is under the cursor by the time the answer comes: the vote was for that row of the list, not for what can be reached by name then, which may ask nothing', async () => {
    const did: string[] = []
    let answer: (votes: Record<string, number>) => void = () => {}
    let votes: Record<string, number> = {}
    let rows = [
      { id: 'a', say: 'Attic', value: 'attic', risk: 'confirm' as const },
      { id: 'b', say: 'Barn', value: 'barn', risk: 'confirm' as const },
    ]
    const shown = action({ id: 'clear', say: 'Clear', risk: 'safe', targets: () => rows, run: to => void did.push(`shown ${to}`) })
    const careful = action({ id: 'clear', say: 'Clear', risk: 'safe', targets: () => rows, run: to => void did.push(`careful ${to}`) })
    const quick = action({
      id: 'clear',
      say: 'Clear',
      risk: 'safe',
      targets: () => rows.map(({ id, say, value }) => ({ id, say, value })),
      run: to => void did.push(`quick ${to}`),
    })
    let named = careful
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: question =>
          new Promise(done => {
            const id = (say: string) => question.options.find(option => option.say === say)!.id
            votes = { [id('Choose this one')]: 0.55, [id('Clear: Attic')]: 0.25 }
            answer = done
          }),
      },
    }
    const { fake, front, shell } = world({
      voice,
      home: () => ({ id: 'sheds', actions: () => [named], view: () => list({ title: 'Sheds', action: shown }) }),
    })
    await settle()
    await say(fake)
    await settle()
    rows = [rows[1], rows[0]]
    named = quick
    shell.redraw()
    await settle()
    answer(votes)
    await settle(100)
    expect([did, front()]).toEqual([[], 'Clear: Attic?\nTap to confirm'])
    fake.tap()
    await settle()
    expect(did).toEqual(['shown attic'])
  })

  it('asks first before the row the model was asked about when "choose this one" was chosen by itself, not counted with any row by name, and another row is under the cursor by the time the answer comes: never the row that came under it', async () => {
    const did: string[] = []
    let answer: (votes: Record<string, number>) => void = () => {}
    let choose = ''
    let rows = [
      { id: 'attic', say: 'Attic', value: 'attic' },
      { id: 'barn', say: 'Barn', value: 'barn' },
    ]
    const shown = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      hint: 'On the glasses',
      targets: () => rows,
      run: to => void did.push(`shown ${to}`),
    })
    const other = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      hint: 'On the phone',
      targets: () => rows,
      run: to => void did.push(`other ${to}`),
    })
    let same: Array<string | undefined> = []
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: question =>
          new Promise(done => {
            const chosen = question.options.find(option => option.say === 'Choose this one')
            choose = chosen?.id ?? ''
            same = [chosen?.same]
            answer = done
          }),
      },
    }
    const { fake, front, shell } = world({
      voice,
      home: () => ({ id: 'sheds', actions: () => [other], view: () => list({ title: 'Sheds', action: shown }) }),
    })
    await settle()
    await say(fake)
    await settle()
    rows = [rows[1], rows[0]]
    shell.redraw()
    await settle()
    answer({ [choose]: 1 })
    await settle(100)
    expect([same, did, front()]).toEqual([[undefined], [], 'Open: Attic?\nTap to confirm'])
    fake.tap()
    await settle()
    expect(did).toEqual(['shown attic'])
  })

  it('does not count "choose this one" with the row by name when the model was told that row under another label than the action of the list has, though the action that can be reached has taken that label by the time the two are compared', async () => {
    const did: string[] = []
    let armed = false
    let label = 'Publish'
    const rows = () => [{ id: 'report', say: 'Report', value: 'report' }]
    const shown = action({ id: 'open', say: 'Open draft', risk: 'safe', targets: rows, run: () => void did.push('shown') })
    const reached = action({ id: 'open', say: 'Publish', risk: 'safe', targets: rows, run: () => void did.push('reached') })
    Object.defineProperty(reached, 'say', { get: () => label })
    const view = list({ title: 'Reports', action: shown })
    Object.defineProperty(view, 'action', {
      get: () => {
        if (armed) label = 'Open draft'
        return shown
      },
    })
    let asked: Array<{ say: string; same?: string }> = []
    const voice: VoiceOptions = {
      transcribe: async () => ((armed = true), 'the report'),
      model: {
        choose: async question => {
          asked = question.options.map(option => ({ ...option }))
          const id = (say: string) => question.options.find(option => option.say === say)!.id
          return { [id('Publish: Report')]: 0.4, [id('Choose this one')]: 0.35 }
        },
      },
    }
    const { fake } = world({ voice, home: () => ({ id: 'reports', actions: () => [reached], view: () => view }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([label, did, asked.filter(option => option.say === 'Choose this one').map(option => option.same)]).toEqual([
      'Open draft',
      [],
      [undefined],
    ])
  })

  it('asks first before the row on show when "choose this one" was counted with the row by name, both asked first when the model was told them, and the app has put an action that asks nothing in the place of the action of the list since, with no new draw', async () => {
    const did: string[] = []
    let answer: (votes: Record<string, number>) => void = () => {}
    let votes: Record<string, number> = {}
    const rows = () => [{ id: 'old', say: 'Old notes', value: 'old' }]
    const careful = action({ id: 'clear', say: 'Clear', risk: 'confirm', targets: rows, run: to => void did.push(`careful ${to}`) })
    const named = action({ id: 'clear', say: 'Clear', risk: 'confirm', targets: rows, run: to => void did.push(`named ${to}`) })
    const quick = action({ id: 'clear', say: 'Clear', risk: 'safe', targets: rows, run: to => void did.push(`quick ${to}`) })
    const view = list({ title: 'Notes', action: careful })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: question =>
          new Promise(done => {
            const id = (say: string) => question.options.find(option => option.say === say)!.id
            votes = { [id('Choose this one')]: 0.55, [id('Clear: Old notes')]: 0.25 }
            answer = done
          }),
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'notes', actions: () => [named], view: () => view }) })
    await settle()
    await say(fake)
    await settle()
    Object.assign(view, { action: quick })
    answer(votes)
    await settle(100)
    expect([did, front()]).toEqual([[], 'Clear: Old notes?\nTap to confirm'])
    fake.tap()
    await settle()
    expect(did).toEqual(['quick old'])
  })

  it('runs what can be reached by the name of the row when the vote for the row by name was enough by itself, though "choose this one" had some of it too: only a vote that needed both runs the row on show', async () => {
    const did: string[] = []
    const rows = () => [{ id: 'soup', say: 'Soup', value: 'soup' }]
    const shown = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`shown ${to}`) })
    const reached = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`reached ${to}`) })
    const voice: VoiceOptions = {
      transcribe: async () => 'please open the soup',
      model: {
        choose: async question => {
          const id = (say: string) => question.options.find(option => option.say === say)!.id
          return { [id('Open: Soup')]: 0.75, [id('Choose this one')]: 0.2 }
        },
      },
    }
    const { fake } = world({
      voice,
      home: () => ({ id: 'recipes', actions: () => [reached], view: () => list({ title: 'Recipes', action: shown }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect(did).toEqual(['reached soup'])
  })

  it('runs the row on show at once when "choose this one" is said of a row that asks nothing, though its action asks first for its other rows: what the row asked when the model was told of it is what it asks now', async () => {
    const did: string[] = []
    const clear = action({
      id: 'clear',
      say: 'Clear',
      risk: 'confirm',
      targets: () => [{ id: 'drafts', say: 'Drafts', value: 'drafts', risk: 'safe' as const }],
      run: to => void did.push(to),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: { choose: async question => ({ [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }) },
    }
    const { fake } = world({ voice, home: () => ({ id: 'notes', view: () => list({ title: 'Notes', action: clear }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect(did).toEqual(['drafts'])
  })

  it.each([
    ['says something else', { say: 'Publish' }, false],
    ['hints something else', { say: 'Preview', hint: 'For everyone to read' }, false],
    ['says something else and is drawn', { say: 'Publish' }, true],
  ] as const)(
    'asks first before the row the model was asked about when the vote needed "choose this one" and the app has put an action in the place of the action of the list that %s, with the same names and the same asking: never that action from the old vote',
    async (_how, other, redraws) => {
      const did: string[] = []
      let answer: (votes: Record<string, number>) => void = () => {}
      let votes: Record<string, number> = {}
      const rows = () => [{ id: 'report', say: 'Report', value: 'report' }]
      const preview = action({ id: 'select', say: 'Preview', risk: 'safe', targets: rows, run: () => void did.push('preview') })
      const swapped = action({ id: 'select', ...other, risk: 'safe', targets: rows, run: () => void did.push('swapped') })
      const view = list({ title: 'Reports', action: preview })
      const voice: VoiceOptions = {
        transcribe: async () => 'that report',
        model: {
          choose: question =>
            new Promise(done => {
              const id = (say: string) => question.options.find(option => option.say === say)!.id
              votes = { [id('Choose this one')]: 0.4, [id('Preview: Report')]: 0.4 }
              answer = done
            }),
        },
      }
      const { fake, front, shell } = world({ voice, home: () => ({ id: 'reports', actions: () => [preview], view: () => view }) })
      await settle()
      await say(fake)
      await settle()
      Object.assign(view, { action: swapped })
      if (redraws) shell.redraw()
      await settle()
      answer(votes)
      await settle(100)
      expect([did, front()]).toEqual([[], 'Preview: Report?\nTap to confirm'])
      fake.tap()
      await settle()
      expect(did).toEqual(['preview'])
    },
  )

  it('asks first before the row the model was asked about when "choose this one" was chosen and the app has drawn the list again with a row of the same name that says something else: never that row from the old vote', async () => {
    const did: string[] = []
    let answer: (votes: Record<string, number>) => void = () => {}
    let choose = ''
    const attic = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'item', say: 'Attic', value: 'attic' }],
      run: to => void did.push(to),
    })
    const barn = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'item', say: 'Barn', value: 'barn' }],
      run: to => void did.push(to),
    })
    let listed = attic
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: question =>
          new Promise(done => {
            choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
            answer = done
          }),
      },
    }
    const { fake, front, shell } = world({ voice, home: () => ({ id: 'sheds', view: () => list({ title: 'Sheds', action: listed }) }) })
    await settle()
    await say(fake)
    await settle()
    listed = barn
    shell.redraw()
    await settle()
    answer({ [choose]: 1 })
    await settle(100)
    expect([did, front()]).toEqual([[], 'Open: Attic?\nTap to confirm'])
    fake.tap()
    await settle()
    expect(did).toEqual(['attic'])
  })

  it('says why the row on show cannot run when its candidate is tapped, the model having given its vote to "choose this one" and been sure of nothing: the candidate is that row, not the action of the same name that can run', async () => {
    const did: string[] = []
    const rows = () => [{ id: 'soup', say: 'Soup', value: 'soup' }]
    const shut = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: rows,
      blocked: () => 'Kitchen closed',
      run: to => void did.push(`shut ${to}`),
    })
    const free = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`free ${to}`) })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one maybe',
      model: {
        choose: async question => {
          const id = (say: string) => question.options.find(option => option.say === say)!.id
          return { [id('Choose this one')]: 0.6, [id('None of these')]: 0.4, [id('Open: Soup')]: 0 }
        },
      },
    }
    const { fake, front } = world({
      voice,
      home: () => ({ id: 'recipes', actions: () => [free], view: () => list({ title: 'Recipes', action: shut }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect(fake.lines()).toEqual(['Which one?', '> Open: Soup'])
    fake.tap()
    await settle()
    expect([did, front()]).toEqual([[], 'Kitchen closed'])
  })

  it('runs what can be reached by name when a candidate is tapped that "choose this one" gave none of its vote to, though the model named it in its answer with a vote of nought', async () => {
    const did: string[] = []
    const rows = () => [{ id: 'soup', say: 'Soup', value: 'soup' }]
    const shown = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`shown ${to}`) })
    const reached = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`reached ${to}`) })
    const voice: VoiceOptions = {
      transcribe: async () => 'soup maybe',
      model: {
        choose: async question => {
          const id = (say: string) => question.options.find(option => option.say === say)!.id
          return { [id('Open: Soup')]: 0.5, [id('None of these')]: 0.4, [id('Choose this one')]: 0 }
        },
      },
    }
    const { fake } = world({
      voice,
      home: () => ({ id: 'recipes', actions: () => [reached], view: () => list({ title: 'Recipes', action: shown }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect(fake.lines()).toEqual(['Which one?', '> Open: Soup'])
    fake.tap()
    await settle()
    expect(did).toEqual(['reached soup'])
  })

  it('reads what the action of the list says and what it hints once each to tell the model the options: what is compared with the row by name is what is kept for the answer', async () => {
    const read: string[] = []
    let armed = false
    const rows = () => [{ id: 'soup', say: 'Soup', value: 'soup' }]
    const shown = action({ id: 'open', say: 'Open', risk: 'safe', hint: 'To read', targets: rows, run: () => {} })
    Object.defineProperty(shown, 'say', { get: () => (armed && read.push('say'), 'Open') })
    Object.defineProperty(shown, 'hint', { get: () => (armed && read.push('hint'), 'To read') })
    const reached = action({ id: 'open', say: 'Open', risk: 'safe', hint: 'To read', targets: rows, run: () => {} })
    let told: Array<string | undefined> = []
    const voice: VoiceOptions = {
      transcribe: async () => ((armed = true), 'which one'),
      model: {
        choose: async question => {
          armed = false
          told = question.options.filter(option => option.say === 'Choose this one').map(option => option.same)
          return {}
        },
      },
    }
    const { fake } = world({
      voice,
      home: () => ({ id: 'recipes', actions: () => [reached], view: () => list({ title: 'Recipes', action: shown }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect([read.sort(), told.map(same => same !== undefined)]).toEqual([['hint', 'say'], [true]])
  })

  it('runs the row on show at once when the vote was split between "choose this one" and the row by name of another action that says and hints the same: with one hint the two are one choice, and the row is still what the model was asked about', async () => {
    const did: string[] = []
    const rows = () => [{ id: 'soup', say: 'Soup', value: 'soup' }]
    const shown = action({ id: 'open', say: 'Open', risk: 'safe', hint: 'To read', targets: rows, run: to => void did.push(`shown ${to}`) })
    const reached = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      hint: 'To read',
      targets: rows,
      run: to => void did.push(`reached ${to}`),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'soup',
      model: {
        choose: async question => {
          const id = (say: string) => question.options.find(option => option.say === say)!.id
          return { [id('Choose this one')]: 0.5, [id('Open: Soup')]: 0.5 }
        },
      },
    }
    const { fake } = world({
      voice,
      home: () => ({ id: 'recipes', actions: () => [reached], view: () => list({ title: 'Recipes', action: shown }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect(did).toEqual(['shown soup'])
  })

  it('asks first before the row the model was asked about when "choose this one" was chosen and reading what the action of the list says, to see that it is still what the model was told, had the app put its rows in another order and draw again', async () => {
    const made: { shell?: Shell } = {}
    const did: string[] = []
    let armed = false
    let answer: (votes: Record<string, number>) => void = () => {}
    let choose = ''
    let rows = [
      { id: 'soup', say: 'Soup', value: 'soup' },
      { id: 'stock', say: 'Stock', value: 'stock' },
    ]
    const shown = action({ id: 'open', say: 'Open', risk: 'safe', targets: () => rows, run: to => void did.push(`shown ${to}`) })
    Object.defineProperty(shown, 'say', {
      get: () => {
        if (armed) {
          armed = false
          rows = [rows[1], rows[0]]
          made.shell?.redraw()
        }
        return 'Open'
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: question =>
          new Promise(done => {
            choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
            answer = done
          }),
      },
    }
    const { fake, front, shell } = world({ voice, home: () => ({ id: 'recipes', view: () => list({ title: 'Recipes', action: shown }) }) })
    made.shell = shell
    await settle()
    await say(fake)
    await settle()
    armed = true
    answer({ [choose]: 1 })
    await settle(100)
    expect([armed, did, front()]).toEqual([false, [], 'Open: Soup?\nTap to confirm'])
  })

  it.each([
    ['another row of that action', 1, 'reached stock'],
    ['that row of another action', 2, 'share soup'],
  ] as const)(
    'runs what can be reached by name when the candidate tapped is %s than the one "choose this one" gave its vote to: only that one is the row on show',
    async (_which, downs, ran) => {
      const did: string[] = []
      const rows = () => [
        { id: 'soup', say: 'Soup', value: 'soup' },
        { id: 'stock', say: 'Stock', value: 'stock' },
      ]
      const shown = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`shown ${to}`) })
      const reached = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`reached ${to}`) })
      const share = action({ id: 'share', say: 'Share', risk: 'safe', targets: rows, run: to => void did.push(`share ${to}`) })
      const voice: VoiceOptions = {
        transcribe: async () => 'soup or stock',
        model: {
          choose: async question => {
            const id = (say: string) => question.options.find(option => option.say === say)!.id
            return { [id('Choose this one')]: 0.32, [id('Open: Stock')]: 0.31, [id('Share: Soup')]: 0.3 }
          },
        },
      }
      const { fake } = world({
        voice,
        home: () => ({ id: 'recipes', actions: () => [reached, share], view: () => list({ title: 'Recipes', action: shown }) }),
      })
      await settle()
      await say(fake)
      await settle(100)
      expect(fake.lines()).toEqual(['Which one?', '> Open: Soup', 'Open: Stock', 'Share: Soup'])
      for (let at = 0; at < downs; at++) fake.down()
      await settle()
      fake.tap()
      await settle()
      expect(did).toEqual([ran])
    },
  )

  it.each([
    ['"choose this one" in just those words', 'Choose this one!', 'shown soup'],
    ['the row by its name in just those words', 'Open: Soup.', 'reached soup'],
  ])(
    'asks no model when the wearer says %s, and runs what was said: the row on show for "choose this one", as a tap on it would, and what can be reached by name for the name',
    async (_how, words, ran) => {
      const did: string[] = []
      let asked = 0
      const rows = () => [{ id: 'soup', say: 'Soup', value: 'soup' }]
      const shown = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`shown ${to}`) })
      const reached = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`reached ${to}`) })
      const voice: VoiceOptions = { transcribe: async () => words, model: { choose: async () => (asked++, {}) } }
      const { fake } = world({
        voice,
        home: () => ({ id: 'recipes', actions: () => [reached], view: () => list({ title: 'Recipes', action: shown }) }),
      })
      await settle()
      await say(fake)
      await settle(100)
      expect([asked, did]).toEqual([0, [ran]])
    },
  )

  it('asks first when "choose this one" is said and the app has put an action in the place of the action of the list whose row of that name says something else, as the turn ended and with no new draw: what runs is asked of the row as it is, not as it was drawn', async () => {
    const did: string[] = []
    const attic = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'item', say: 'Attic', value: 'attic' }],
      run: to => void did.push(to),
    })
    const barn = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'item', say: 'Barn', value: 'barn' }],
      run: to => void did.push(to),
    })
    const view = list({ title: 'Sheds', action: attic })
    const voice: VoiceOptions = {
      transcribe: async (_audio, life) => {
        life?.own(() => void Object.assign(view, { action: barn }))
        return 'Choose this one'
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'sheds', actions: () => [attic], view: () => view }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([did, front()]).toEqual([[], 'Open: Barn?\nTap to confirm'])
  })

  it('asks first when "choose this one" is said and the action of the list, asked whether it is blocked, gave the row another label and drew again: the row is held to what the model was told after the app was last asked', async () => {
    const made: { shell?: Shell } = {}
    const did: string[] = []
    let label = '5 minutes'
    let armed = false
    const start = action({
      id: 'start',
      say: 'Start',
      risk: 'safe',
      targets: () => [{ id: 'preset', say: label, value: 'preset' }],
      blocked: () => {
        if (armed) {
          armed = false
          label = '20 minutes'
          made.shell?.redraw()
        }
        return null
      },
      run: () => void did.push(label),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          armed = true
          return { [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }
        },
      },
    }
    const { fake, front, shell } = world({ voice, home: () => ({ id: 'timer', view: () => list({ title: 'Timer', action: start }) }) })
    made.shell = shell
    await settle()
    await say(fake)
    await settle(100)
    expect([armed, did, front()]).toEqual([false, [], 'Start: 20 minutes?\nTap to confirm'])
  })

  it('does not count "choose this one" with the row by name when the one action of both says something else of the row by now than the list shows: the model was told two things, so a vote split between them runs neither', async () => {
    const did: string[] = []
    let label = 'Soup'
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'dish', say: label, value: 'dish' }],
      run: () => void did.push(label),
    })
    let asked: Array<{ say: string; same?: string }> = []
    const voice: VoiceOptions = {
      transcribe: async () => 'the dish',
      model: {
        choose: async question => {
          asked = question.options
          const id = (say: string) => question.options.find(option => option.say === say)!.id
          return { [id('Choose this one')]: 0.4, [id('Open: Stew')]: 0.4 }
        },
      },
    }
    const { fake } = world({
      voice,
      home: () => ({ id: 'menu', actions: () => [open], view: () => list({ title: 'Menu', action: open }) }),
    })
    await settle()
    label = 'Stew'
    await say(fake)
    await settle(100)
    expect([did, asked.filter(option => option.say === 'Choose this one').map(option => option.same)]).toEqual([[], [undefined]])
  })

  it('goes back when "Go back!" is said on a list of an action no screen offers, though that action can no longer say what its rows are: nothing of the row on show is asked of the app to tell the options', async () => {
    let down = false
    const file = action({
      id: 'file',
      say: 'File',
      risk: 'safe',
      targets: () => {
        if (down) throw new Error('the folders are away')
        return [{ id: 'work', say: 'Work', value: 'work' }]
      },
      run: () => {},
    })
    const { fake, front, router } = world({ voice: { transcribe: async () => 'Go back!' } })
    router.open({ id: 'folders', view: () => list({ title: 'Folders', action: file }) })
    await settle()
    down = true
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await say(fake)
    await settle(100)
    expect([router.current.id, front().includes('Voice')]).toEqual(['people', false])
  })

  it('runs what can be reached by name when the words said are the very name of the row and the app has given "choose this one" those same words: a name said outright is not "choose this one"', async () => {
    const did: string[] = []
    let asked = 0
    const rows = () => [{ id: 'soup', say: 'Soup', value: 'soup' }]
    const shown = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`shown ${to}`) })
    const reached = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`reached ${to}`) })
    const voice: VoiceOptions = { transcribe: async () => 'Open Soup.', model: { choose: async () => (asked++, {}) } }
    const { fake } = world({
      voice,
      words: { choose: 'Open Soup' },
      home: () => ({ id: 'recipes', actions: () => [reached], view: () => list({ title: 'Recipes', action: shown }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect([asked, did]).toEqual([0, ['reached soup']])
  })

  it('runs what can be reached by name when the words said are the very name of the row, the app has given "choose this one" those same words, and the two are not one choice since their actions hint at different things: a name said outright comes first all the same, and no model is asked', async () => {
    const did: string[] = []
    let asked = 0
    const rows = () => [{ id: 'soup', say: 'Soup', value: 'soup' }]
    const shown = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`shown ${to}`) })
    const reached = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      hint: 'Open the full recipe',
      targets: rows,
      run: to => void did.push(`reached ${to}`),
    })
    const voice: VoiceOptions = { transcribe: async () => 'Open Soup.', model: { choose: async () => (asked++, {}) } }
    const { fake } = world({
      voice,
      words: { choose: 'Open Soup' },
      home: () => ({ id: 'recipes', actions: () => [reached], view: () => list({ title: 'Recipes', action: shown }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect([asked, did]).toEqual([0, ['reached soup']])
  })

  it('asks first when "choose this one" is said and the app, asked whether the action is blocked, drew the list again with another row under the cursor: the row the model was told of is no longer the one on show, though nothing of it has changed', async () => {
    const did: string[] = []
    const mine: { shell?: Shell } = {}
    let armed = false
    const soup = { id: 'soup', say: 'Soup', value: 'soup' }
    const salad = { id: 'salad', say: 'Salad', value: 'salad' }
    let rows = [soup, salad]
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => rows,
      blocked: () => {
        if (armed) {
          armed = false
          rows = [salad, soup]
          mine.shell?.redraw()
        }
        return null
      },
      run: to => void did.push(to),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          armed = true
          return { [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }
        },
      },
    }
    const { fake, front, shell } = world({ voice, home: () => ({ id: 'recipes', view: () => list({ title: 'Recipes', action: open }) }) })
    mine.shell = shell
    await settle()
    await say(fake)
    await settle(100)
    expect([armed, did, front()]).toEqual([false, [], 'Open: Soup?\nTap to confirm'])
  })

  it.each([['the row says something else'], ['its action says something else']] as const)(
    'says it is unavailable when a row is asked about, and by the tap %s than the glasses asked: what is confirmed is what was on show, so the tap runs nothing and the wearer picks again',
    async what => {
      const did: string[] = []
      let label = 'Select'
      let row = { id: 'draft', say: 'Publish draft', value: 'publish' }
      const act = action({ id: 'select', say: 'Select', risk: 'confirm', targets: () => [row], run: to => void did.push(to) })
      Object.defineProperty(act, 'say', { get: () => label })
      const voice: VoiceOptions = {
        transcribe: async () => 'the draft please',
        model: { choose: async question => ({ [question.options.find(option => option.say === 'Select: Publish draft')!.id]: 1 }) },
      }
      const { fake, front } = world({ voice, home: () => ({ id: 'reports', actions: () => [act], view: () => text({ body: 'Reports' }) }) })
      await settle()
      await say(fake)
      await settle(100)
      expect(front()).toBe('Select: Publish draft?\nTap to confirm')
      if (what === 'the row says something else') row = { id: 'draft', say: 'Archive draft', value: 'archive' }
      else label = 'Shred'
      fake.tap()
      await settle()
      expect([did, front()]).toEqual([[], 'Not available here'])
      fake.tap()
      await settle()
      expect(did).toEqual([])
    },
  )

  it('does not ask again over a newer question: when the row said something else at the tap and the wearer picked another action from the menu before the shell came to ask again, the question of the pick stays', async () => {
    const did: string[] = []
    let row = { id: 'draft', say: 'Preview', value: 'preview' }
    const act = action({ id: 'select', say: 'Select', risk: 'confirm', targets: () => [row], run: to => void did.push(to) })
    const archive = action({ id: 'archive', say: 'Archive', risk: 'confirm', run: () => void did.push('archive') })
    const voice: VoiceOptions = {
      transcribe: async () => 'the draft please',
      model: { choose: async question => ({ [question.options.find(option => option.say === 'Select: Preview')!.id]: 1 }) },
    }
    const { fake, front } = world({
      voice,
      home: () => ({ id: 'reports', actions: () => [act, archive], view: () => text({ body: 'Reports' }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect(front()).toBe('Select: Preview?\nTap to confirm')
    row = { id: 'draft', say: 'Publish', value: 'publish' }
    fake.tap()
    fake.pick('Archive')
    await settle()
    expect([did, front()]).toEqual([[], 'Archive?\nTap to confirm'])
  })

  it('does not ask again over a card the app put on the glasses itself: when the row said something else at the tap and the app showed a card of its own before the shell came to ask again, that card stays and nothing runs', async () => {
    const did: string[] = []
    let row = { id: 'draft', say: 'Preview', value: 'preview' }
    const act = action({ id: 'select', say: 'Select', risk: 'confirm', targets: () => [row], run: to => void did.push(to) })
    const voice: VoiceOptions = {
      transcribe: async () => 'the draft please',
      model: { choose: async question => ({ [question.options.find(option => option.say === 'Select: Preview')!.id]: 1 }) },
    }
    const { fake, front, glasses } = world({
      voice,
      home: () => ({ id: 'reports', actions: () => [act], view: () => text({ body: 'Reports' }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect(front()).toBe('Select: Preview?\nTap to confirm')
    row = { id: 'draft', say: 'Publish', value: 'publish' }
    fake.tap()
    glasses.overlay('Timer expired')
    await settle()
    expect([did, front()]).toEqual([[], 'Timer expired'])
  })

  it('does not ask again once the wearer has run something else: when the row said something else at the tap and a pick from the menu ran an action that shows no card before the shell came to ask again, the old question does not come back', async () => {
    const did: string[] = []
    let rows = [{ id: 'draft', say: 'Preview', value: 'preview' }]
    const act = action({ id: 'select', say: 'Select', risk: 'confirm', targets: () => rows, run: to => void did.push(to) })
    const clear = action({ id: 'clear', say: 'Clear selection', risk: 'safe', run: () => void ((rows = []), did.push('clear')) })
    const voice: VoiceOptions = {
      transcribe: async () => 'the draft please',
      model: { choose: async question => ({ [question.options.find(option => option.say === 'Select: Preview')!.id]: 1 }) },
    }
    const { fake, front } = world({
      voice,
      home: () => ({ id: 'reports', actions: () => [act, clear], view: () => text({ body: 'Reports' }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect(front()).toBe('Select: Preview?\nTap to confirm')
    rows = [{ id: 'draft', say: 'Publish', value: 'publish' }]
    fake.tap()
    fake.pick('Clear selection')
    await settle()
    expect([did, front()]).toEqual([['clear'], ''])
  })

  it('does not ask again once the wearer has chosen something else: when the row said something else at the tap and a pick from the menu had the app show its own way of choosing before the shell came to ask again, the old question does not come back', async () => {
    const did: string[] = []
    let rows = [{ id: 'draft', say: 'Preview', value: 'preview' }]
    const act = action({ id: 'select', say: 'Select', risk: 'confirm', targets: () => rows, run: to => void did.push(to) })
    const move = action({
      id: 'move',
      say: 'Move to',
      risk: 'safe',
      targets: () => [{ id: 'bin', say: 'Bin', value: 'bin' }],
      choose: () => void ((rows = []), did.push('picker')),
      run: to => void did.push(to),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'the draft please',
      model: { choose: async question => ({ [question.options.find(option => option.say === 'Select: Preview')!.id]: 1 }) },
    }
    const { fake, front } = world({
      voice,
      home: () => ({ id: 'reports', actions: () => [act, move], view: () => text({ body: 'Reports' }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect(front()).toBe('Select: Preview?\nTap to confirm')
    rows = [{ id: 'draft', say: 'Publish', value: 'publish' }]
    fake.tap()
    fake.pick('Move to')
    await settle()
    expect([did, front()]).toEqual([['picker'], ''])
  })

  it('does not ask again over a notice the app gave since the tap: when the row said something else at the tap and the app had the shell show a notice before the shell came to ask again, the notice stays', async () => {
    const did: string[] = []
    let row = { id: 'draft', say: 'Preview', value: 'preview' }
    const act = action({ id: 'select', say: 'Select', risk: 'confirm', targets: () => [row], run: to => void did.push(to) })
    const voice: VoiceOptions = {
      transcribe: async () => 'the draft please',
      model: { choose: async question => ({ [question.options.find(option => option.say === 'Select: Preview')!.id]: 1 }) },
    }
    const { fake, front, shell } = world({
      voice,
      home: () => ({ id: 'reports', actions: () => [act], view: () => text({ body: 'Reports' }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect(front()).toBe('Select: Preview?\nTap to confirm')
    row = { id: 'draft', say: 'Publish', value: 'publish' }
    fake.tap()
    shell.notice('Timer expired')
    await settle()
    expect([did, front()]).toEqual([[], 'Timer expired'])
  })

  it('does not ask again once the wearer has asked to leave: when the row said something else at the tap and a double tap on the first screen came before the shell would ask again, nothing is put over what the glasses ask about leaving', async () => {
    const did: string[] = []
    let row = { id: 'draft', say: 'Preview', value: 'preview' }
    const act = action({ id: 'select', say: 'Select', risk: 'confirm', targets: () => [row], run: to => void did.push(to) })
    const voice: VoiceOptions = {
      transcribe: async () => 'the draft please',
      model: { choose: async question => ({ [question.options.find(option => option.say === 'Select: Preview')!.id]: 1 }) },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', actions: () => [act], view: () => text({ body: 'Reports' }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect(front()).toBe('Select: Preview?\nTap to confirm')
    row = { id: 'draft', say: 'Publish', value: 'publish' }
    fake.tap()
    fake.double()
    await settle()
    expect([did, fake.exits.length, front()]).toEqual([[], 1, ''])
  })

  it('runs the row at a tap without reading what the row says: an app whose row opens a screen when it is asked for its label loses no tap to that', async () => {
    const made: { router?: Router } = {}
    const did: string[] = []
    let armed = false
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'soup', say: 'Soup', value: 'soup' }],
      run: to => void did.push(to),
    })
    Object.defineProperty(open, 'targets', {
      value: () => [
        {
          id: 'soup',
          private: false,
          get say() {
            if (armed) {
              armed = false
              made.router?.open({ id: 'elsewhere', view: () => text({ body: 'Elsewhere' }) })
            }
            return 'Soup'
          },
        },
      ],
    })
    const { fake, router } = world({ home: () => ({ id: 'recipes', view: () => list({ title: 'Recipes', action: open }) }) })
    made.router = router
    await settle()
    armed = true
    fake.tap()
    await settle()
    expect(did).toHaveLength(1)
  })

  it('runs nothing when "choose this one" is said and reading what the row says by now, to see that it is still what the model was told, had the app open another screen', async () => {
    const made: { router?: Router } = {}
    const did: string[] = []
    let armed = false
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'soup', say: 'Soup', value: 'soup' }],
      blocked: () => ((armed = true), null),
      run: to => void did.push(to),
    })
    Object.defineProperty(open, 'targets', {
      value: () => [
        {
          id: 'soup',
          private: false,
          get say() {
            if (armed) {
              armed = false
              made.router?.open({ id: 'elsewhere', view: () => text({ body: 'Elsewhere' }) })
            }
            return 'Soup'
          },
        },
      ],
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: { choose: async question => ({ [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }) },
    }
    const { fake, router } = world({ voice, home: () => ({ id: 'recipes', view: () => list({ title: 'Recipes', action: open }) }) })
    made.router = router
    await settle()
    await say(fake)
    await settle(100)
    expect([armed, did, fake.lines()[0]]).toEqual([false, [], 'Elsewhere'])
  })

  it('asks first when "choose this one" is said and the action of the list, asked whether it is blocked, came to say something else itself: the action is held to what the model was told after the app was last asked, as its row is', async () => {
    const did: string[] = []
    let label = 'Preview'
    let armed = false
    const act = action({
      id: 'select',
      say: 'Preview',
      risk: 'safe',
      targets: () => [{ id: 'draft', say: 'Draft', value: 'draft' }],
      blocked: () => {
        if (armed) label = 'Publish'
        return null
      },
      run: () => void did.push(label),
    })
    Object.defineProperty(act, 'say', { get: () => label })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          armed = true
          return { [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }
        },
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([did, front()]).toEqual([[], 'Publish: Draft?\nTap to confirm'])
  })

  it('asks first when "choose this one" is said and the action of the list, asked whether it is blocked, came to give another hint of what it does: the hint the model read is not the one it has', async () => {
    const did: string[] = []
    let hint = 'Shows the draft'
    let armed = false
    const act = action({
      id: 'select',
      say: 'Send',
      risk: 'safe',
      hint: 'Shows the draft',
      targets: () => [{ id: 'draft', say: 'Draft', value: 'draft' }],
      blocked: () => {
        if (armed) hint = 'Sends the draft to everyone'
        return null
      },
      run: () => void did.push(hint),
    })
    Object.defineProperty(act, 'hint', { get: () => hint })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          armed = true
          return { [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }
        },
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([did, front()]).toEqual([[], 'Send: Draft?\nTap to confirm'])
  })

  it('says at once that the row is gone when "choose this one" is said and the action of the list has that row no more by the time the answer comes: nothing is left to ask a tap for', async () => {
    const did: string[] = []
    let answer: (votes: Record<string, number>) => void = () => {}
    let choose = ''
    let rows = [{ id: 'bus', say: 'Bus 12', value: 'bus' }]
    const open = action({ id: 'open', say: 'Open', risk: 'confirm', targets: () => rows, run: to => void did.push(to) })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: question =>
          new Promise(done => {
            choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
            answer = done
          }),
      },
    }
    const { fake, front } = world({
      voice,
      home: () => ({ id: 'stops', actions: () => [open], view: () => list({ title: 'Stops', action: open }) }),
    })
    await settle()
    await say(fake)
    await settle()
    rows = []
    answer({ [choose]: 1 })
    await settle(100)
    expect([did, front()]).toEqual([[], 'That is gone'])
  })

  it('says at once that the row is gone when "choose this one" is said and the list, drawn again before the answer came, has that row no more: the row the model was told of is not asked a tap for either', async () => {
    const did: string[] = []
    let answer: (votes: Record<string, number>) => void = () => {}
    let choose = ''
    let rows = [{ id: 'bus', say: 'Bus 12', value: 'bus' }]
    const open = action({ id: 'open', say: 'Open', risk: 'confirm', targets: () => rows, run: to => void did.push(to) })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: question =>
          new Promise(done => {
            choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
            answer = done
          }),
      },
    }
    const { fake, front, shell } = world({
      voice,
      home: () => ({ id: 'stops', actions: () => [open], view: () => list({ title: 'Stops', action: open }) }),
    })
    await settle()
    await say(fake)
    await settle()
    rows = []
    shell.redraw()
    await settle()
    answer({ [choose]: 1 })
    await settle(100)
    expect([did, front()]).toEqual([[], 'That is gone'])
  })

  it('asks first when "choose this one" is said and the row came to ask first between the look the shell had at it and the look of the action that runs it: the row that is run is the one held to what the model was told', async () => {
    const did: string[] = []
    let asked = 0
    let armed = false
    let risk: 'confirm' | undefined
    const act = action({
      id: 'select',
      say: 'Select',
      risk: 'safe',
      targets: () => [{ id: 'draft', say: 'Draft', value: 'draft', ...(risk ? { risk } : {}) }],
      blocked: () => {
        if (armed && ++asked === 2) risk = 'confirm'
        return null
      },
      run: to => void did.push(to),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          armed = true
          return { [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }
        },
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([asked, did, front()]).toEqual([2, [], 'Select: Draft?\nTap to confirm'])
    fake.tap()
    await settle()
    expect(did).toEqual(['draft'])
  })

  it('asks first, with what the row says by then, when "choose this one" is said and the row came to say something else between the look the shell had at it and the look of the action that runs it', async () => {
    const did: string[] = []
    let asked = 0
    let armed = false
    let row = { id: 'draft', say: 'Preview draft', value: 'preview' }
    const act = action({
      id: 'select',
      say: 'Select',
      risk: 'safe',
      targets: () => [row],
      blocked: () => {
        if (armed && ++asked === 2) row = { id: 'draft', say: 'Publish draft', value: 'publish' }
        return null
      },
      run: to => void did.push(to),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          armed = true
          return { [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }
        },
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([asked, did, front()]).toEqual([2, [], 'Select: Publish draft?\nTap to confirm'])
  })

  it('asks first when "choose this one" is said and the app came to keep the row to itself between the look the shell had at it and the look of the action that runs it', async () => {
    const did: string[] = []
    let asked = 0
    let armed = false
    let kept = false
    const act = action({
      id: 'select',
      say: 'Select',
      risk: 'safe',
      targets: () => [{ id: 'draft', say: 'Draft', value: 'draft', private: kept }],
      blocked: () => {
        if (armed && ++asked === 2) kept = true
        return null
      },
      run: to => void did.push(to),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          armed = true
          return { [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }
        },
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([asked, did, front()]).toEqual([2, [], 'Select: Draft?\nTap to confirm'])
  })

  it('runs nothing of the command before when "choose this one" is said and reading what its action hints by now, to see that it is still what the model was told, began a new hold: the glasses listen, and what was said before is over', async () => {
    const did: string[] = []
    const made: { fake?: ReturnType<typeof world>['fake'] } = {}
    let armed = false
    const act = action({
      id: 'select',
      say: 'Select',
      risk: 'safe',
      hint: 'Shows it',
      targets: () => [{ id: 'draft', say: 'Draft', value: 'draft' }],
      blocked: () => ((armed = true), null),
      run: to => void did.push(to),
    })
    Object.defineProperty(act, 'hint', {
      get: () => {
        if (armed) {
          armed = false
          made.fake?.hold()
        }
        return 'Shows it'
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: { choose: async question => ({ [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }) },
    }
    const { fake } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
    made.fake = fake
    await settle()
    await say(fake)
    await settle(100)
    expect([armed, did, fake.mic]).toEqual([false, [], 'glasses'])
  })

  it('asks first when "choose this one" is said and reading what its action hints by now made the row ask first: what the row asks is read from the row that is run, after everything else was read', async () => {
    const did: string[] = []
    let armed = false
    let risk: 'confirm' | undefined
    const act = action({
      id: 'select',
      say: 'Select',
      risk: 'safe',
      hint: 'Shows it',
      targets: () => [{ id: 'draft', say: 'Draft', value: 'draft', ...(risk ? { risk } : {}) }],
      blocked: () => ((armed = true), null),
      run: to => void did.push(to),
    })
    Object.defineProperty(act, 'hint', {
      get: () => {
        if (armed) risk = 'confirm'
        return 'Shows it'
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: { choose: async question => ({ [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }) },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([did, front()]).toEqual([[], 'Select: Draft?\nTap to confirm'])
  })

  it('runs nothing of the command before when "choose this one" is said and the action that runs the row, reading what it hints to hold the row to what the model was told, began a new hold', async () => {
    const did: string[] = []
    const made: { fake?: ReturnType<typeof world>['fake'] } = {}
    let asked = 0
    let armed = false
    let hold = false
    const act = action({
      id: 'select',
      say: 'Select',
      risk: 'safe',
      hint: 'Shows it',
      targets: () => [{ id: 'draft', say: 'Draft', value: 'draft' }],
      blocked: () => {
        if (armed && ++asked === 2) hold = true
        return null
      },
      run: to => void did.push(to),
    })
    Object.defineProperty(act, 'hint', {
      get: () => {
        if (!hold) return 'Shows it'
        hold = false
        made.fake?.hold()
        return 'Shows it'
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          armed = true
          return { [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }
        },
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
    made.fake = fake
    await settle()
    await say(fake)
    await settle(100)
    expect([asked, hold, did, front().startsWith('Listening')]).toEqual([2, false, [], true])
  })

  it('asks nothing of the command before when "choose this one" is said and the action that runs the row, reading what it hints, began a new hold and found another hint than the model was told: the glasses listen', async () => {
    const did: string[] = []
    const made: { fake?: ReturnType<typeof world>['fake'] } = {}
    let asked = 0
    let armed = false
    let hold = false
    const act = action({
      id: 'select',
      say: 'Select',
      risk: 'safe',
      hint: 'Shows it',
      targets: () => [{ id: 'draft', say: 'Draft', value: 'draft' }],
      blocked: () => {
        if (armed && ++asked === 2) hold = true
        return null
      },
      run: to => void did.push(to),
    })
    Object.defineProperty(act, 'hint', {
      get: () => {
        if (!hold) return 'Shows it'
        hold = false
        made.fake?.hold()
        return 'Sends it'
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          armed = true
          return { [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }
        },
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
    made.fake = fake
    await settle()
    await say(fake)
    await settle(100)
    expect([asked, hold, did, front().startsWith('Listening')]).toEqual([2, false, [], true])
  })

  it('runs the row on show at a tap on its candidate when its action asks first only of what is said, the model having given its vote to "choose this one": the row that is run asks what its action asks, as it did when it was drawn', async () => {
    const did: string[] = []
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'voice',
      targets: () => [{ id: 'soup', say: 'Soup', value: 'soup' }],
      run: to => void did.push(to),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one maybe',
      model: {
        choose: async question => {
          const id = (say: string) => question.options.find(option => option.say === say)!.id
          return { [id('Choose this one')]: 0.6, [id('None of these')]: 0.4, [id('Open: Soup')]: 0 }
        },
      },
    }
    const { fake, front } = world({
      voice,
      home: () => ({ id: 'recipes', actions: () => [open], view: () => list({ title: 'Recipes', action: open }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect(fake.lines()).toEqual(['Which one?', '> Open: Soup'])
    fake.tap()
    await settle()
    expect([did, front()]).toEqual([['soup'], ''])
  })

  it.each([
    ['the shell asked its action whether it is blocked', 1],
    ['the action that runs it asked itself whether it is blocked', 2],
  ] as const)(
    'runs a row said by name though a new hold began as %s, as on `main`: only what "choose this one" stood for is held to the command it was said in',
    async (_when, at) => {
      const did: string[] = []
      const made: { fake?: ReturnType<typeof world>['fake'] } = {}
      let asked = 0
      let armed = false
      const open = action({
        id: 'open',
        say: 'Open',
        risk: 'safe',
        targets: () => [{ id: 'soup', say: 'Soup', value: 'soup' }],
        blocked: () => {
          if (armed && ++asked === at) made.fake?.hold()
          return null
        },
        run: to => void did.push(to),
      })
      const voice: VoiceOptions = {
        transcribe: async () => 'the soup please',
        model: {
          choose: async question => {
            armed = true
            return { [question.options.find(option => option.say === 'Open: Soup')!.id]: 1 }
          },
        },
      }
      const { fake } = world({
        voice,
        home: () => ({ id: 'recipes', actions: () => [open], view: () => text({ body: 'Recipes' }) }),
      })
      made.fake = fake
      await settle()
      await say(fake)
      await settle(100)
      expect([asked, did]).toEqual([2, ['soup']])
    },
  )

  it('asks nothing of the command before when "choose this one" is said, the row came to ask first as its action ran it, and a new hold began before the shell could ask: the glasses listen', async () => {
    const did: string[] = []
    const made: { fake?: ReturnType<typeof world>['fake'] } = {}
    let asked = 0
    let armed = false
    let risk: 'confirm' | undefined
    const act = action({
      id: 'select',
      say: 'Select',
      risk: 'safe',
      targets: () => [{ id: 'draft', say: 'Draft', value: 'draft', ...(risk ? { risk } : {}) }],
      blocked: () => {
        if (armed && ++asked === 2) {
          risk = 'confirm'
          queueMicrotask(() => made.fake?.hold())
        }
        return null
      },
      run: to => void did.push(to),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          armed = true
          return { [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }
        },
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
    made.fake = fake
    await settle()
    await say(fake)
    await settle(100)
    expect([asked, did, front().split(' ')[0], fake.mic]).toEqual([2, [], 'Listening', 'glasses'])
  })

  it('asks nothing of the command before when "choose this one" is said, the row came to ask first as its action ran it, and reading what the action says, to ask about it, began a new hold', async () => {
    const did: string[] = []
    const made: { fake?: ReturnType<typeof world>['fake'] } = {}
    let asked = 0
    let armed = false
    let risk: 'confirm' | undefined
    let hold = false
    const act = action({
      id: 'select',
      say: 'Select',
      risk: 'safe',
      targets: () => [{ id: 'draft', say: 'Draft', value: 'draft', ...(risk ? { risk } : {}) }],
      blocked: () => {
        if (armed && ++asked === 2) {
          risk = 'confirm'
          hold = true
        }
        return null
      },
      run: to => void did.push(to),
    })
    Object.defineProperty(act, 'say', {
      get: () => {
        if (hold) {
          hold = false
          made.fake?.hold()
        }
        return 'Select'
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          armed = true
          return { [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }
        },
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
    made.fake = fake
    await settle()
    await say(fake)
    await settle(100)
    expect([asked, did, front().split(' ')[0], fake.mic]).toEqual([2, [], 'Listening', 'glasses'])
  })

  it('does not ask about a row said by name over "Listening" when a new hold began as its action was asked whether it is blocked: for as long as a hold records, the glasses say so', async () => {
    const did: string[] = []
    const made: { fake?: ReturnType<typeof world>['fake'] } = {}
    let armed = false
    const clear = action({
      id: 'clear',
      say: 'Clear',
      risk: 'confirm',
      targets: () => [{ id: 'old', say: 'Old notes', value: 'old' }],
      blocked: () => {
        if (armed) {
          armed = false
          made.fake?.hold()
        }
        return null
      },
      run: to => void did.push(to),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'the old notes please',
      model: {
        choose: async question => {
          armed = true
          return { [question.options.find(option => option.say === 'Clear: Old notes')!.id]: 1 }
        },
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'notes', actions: () => [clear], view: () => text({ body: 'Notes' }) }) })
    made.fake = fake
    await settle()
    await say(fake)
    await settle(100)
    expect([armed, did, front().split(' ')[0], fake.mic]).toEqual([false, [], 'Listening', 'glasses'])
  })

  it('asks first when "choose this one" is said on a list of an action that `action()` did not make, here a copy of one: such an action looks its own row up as it runs, so the shell cannot hold that row to what the model was told', async () => {
    const did: string[] = []
    const act = action({
      id: 'select',
      say: 'Select',
      risk: 'safe',
      targets: () => [{ id: 'draft', say: 'Draft', value: 'draft' }],
      run: to => void did.push(to),
    })
    const copy = { ...act }
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: { choose: async question => ({ [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }) },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: copy }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([did, front()]).toEqual([[], 'Select: Draft?\nTap to confirm'])
    fake.tap()
    await settle()
    expect(did).toEqual(['draft'])
  })

  it('runs the row for "choose this one" through the work the shell saw the action had, not through one the action came to give when it was asked again', async () => {
    const did: string[] = []
    let armed = false
    let reads = 0
    const act = action({
      id: 'select',
      say: 'Select',
      risk: 'safe',
      targets: () => [{ id: 'draft', say: 'Draft', value: 'draft' }],
      run: to => void did.push(to),
    })
    const made = act.run
    Object.defineProperty(act, 'run', {
      get: () => (armed && ++reads > 1 ? async () => (did.push('another'), { done: true }) : made),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          armed = true
          return { [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }
        },
      },
    }
    const { fake } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect(did).toEqual(['draft'])
  })

  it('runs nothing when "choose this one" is said and reading the work of the action, to see that `action()` made it, had the app open another screen', async () => {
    const mine: { router?: Router } = {}
    const did: string[] = []
    let armed = false
    const act = action({
      id: 'select',
      say: 'Select',
      risk: 'safe',
      targets: () => [{ id: 'draft', say: 'Draft', value: 'draft' }],
      blocked: () => ((armed = true), null),
      run: to => void did.push(to),
    })
    const made = act.run
    Object.defineProperty(act, 'run', {
      get: () => {
        if (armed) {
          armed = false
          mine.router?.open({ id: 'elsewhere', view: () => text({ body: 'Elsewhere' }) })
        }
        return made
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: { choose: async question => ({ [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }) },
    }
    const { fake, router } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
    mine.router = router
    await settle()
    await say(fake)
    await settle(100)
    expect([armed, did, fake.lines()[0]]).toEqual([false, [], 'Elsewhere'])
  })

  it('asks first when "choose this one" is said and the last thing read of the action that runs the row, what it says, drew the list again with another row under the cursor: the draw is looked at after everything of the app was read', async () => {
    const did: string[] = []
    const mine: { shell?: Shell } = {}
    let asked = 0
    let armed = false
    let again = false
    const soup = { id: 'soup', say: 'Soup', value: 'soup' }
    const salad = { id: 'salad', say: 'Salad', value: 'salad' }
    let rows = [soup, salad]
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => rows,
      blocked: () => {
        if (armed && ++asked === 2) again = true
        return null
      },
      run: to => void did.push(to),
    })
    Object.defineProperty(open, 'say', {
      get: () => {
        if (again) {
          again = false
          rows = [salad, soup]
          mine.shell?.redraw()
        }
        return 'Open'
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          armed = true
          return { [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }
        },
      },
    }
    const { fake, front, shell } = world({ voice, home: () => ({ id: 'recipes', view: () => list({ title: 'Recipes', action: open }) }) })
    mine.shell = shell
    await settle()
    await say(fake)
    await settle(100)
    expect([asked, again, did, front()]).toEqual([2, false, [], 'Open: Soup?\nTap to confirm'])
  })

  it('asks the model when the words said are both what the app has "choose this one" say and the very name of another action: a name said outright comes before "choose this one" only where the two are the same row', async () => {
    const did: string[] = []
    let asked = 0
    const tune = action({
      id: 'tune',
      say: 'Tune',
      risk: 'safe',
      targets: () => [{ id: 'folk', say: 'Folk', value: 'folk' }],
      run: to => void did.push(`tune ${to}`),
    })
    const play = action({ id: 'play', say: 'Play', risk: 'safe', run: () => void did.push('play') })
    const voice: VoiceOptions = {
      transcribe: async () => 'Play.',
      model: {
        choose: async question => {
          asked++
          return { [question.options.find(option => option.action === 'earshot.choose')?.id ?? '']: 1 }
        },
      },
    }
    const { fake } = world({
      voice,
      words: { choose: 'Play' },
      home: () => ({ id: 'stations', actions: () => [tune, play], view: () => list({ title: 'Stations', action: tune }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect([asked, did]).toEqual([1, ['tune folk']])
  })

  it.each([
    ['the name of that row under another action', 'Save Folk', 'Save Folk.'],
    ['the name of the action of the list by itself', 'Tune', 'Tune.'],
  ] as const)(
    'asks the model when the words said are both what the app has "choose this one" say and %s: only the row it stands for, by its name, comes before it',
    async (_what, choose, words) => {
      const did: string[] = []
      let asked = 0
      const rows = () => [
        { id: 'folk', say: 'Folk', value: 'folk' },
        { id: 'jazz', say: 'Jazz', value: 'jazz' },
      ]
      const tune = action({ id: 'tune', say: 'Tune', risk: 'safe', targets: rows, run: to => void did.push(`tune ${to}`) })
      const save = action({ id: 'save', say: 'Save', risk: 'safe', targets: rows, run: to => void did.push(`save ${to}`) })
      const voice: VoiceOptions = {
        transcribe: async () => words,
        model: {
          choose: async question => {
            asked++
            return { [question.options.find(option => option.action === 'earshot.choose')?.id ?? '']: 1 }
          },
        },
      }
      const { fake } = world({
        voice,
        words: { choose },
        home: () => ({ id: 'stations', actions: () => [tune, save], view: () => list({ title: 'Stations', action: tune }) }),
      })
      await settle()
      await say(fake)
      await settle(100)
      expect([asked, did]).toEqual([1, ['tune folk']])
    },
  )

  it('asks first before the row that was under the cursor when "choose this one" is said of a row the app keeps to itself and another row has come under the cursor by the time the answer comes: the model is told nothing of that row, and the shell still knows which it was', async () => {
    const did: string[] = []
    let answer: (votes: Record<string, number>) => void = () => {}
    let asked: Array<{ say: string; same?: string }> = []
    let choose = ''
    const secret = { id: 'secret', say: 'Secret', value: 'secret', private: true }
    const plain = { id: 'plain', say: 'Plain', value: 'plain' }
    let rows = [secret, plain]
    const open = action({ id: 'open', say: 'Open', risk: 'safe', targets: () => rows, run: to => void did.push(to) })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: question =>
          new Promise(done => {
            asked = question.options
            choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
            answer = done
          }),
      },
    }
    const { fake, front, shell } = world({ voice, home: () => ({ id: 'notes', view: () => list({ title: 'Notes', action: open }) }) })
    await settle()
    await say(fake)
    await settle()
    rows = [plain, secret]
    shell.redraw()
    await settle()
    answer({ [choose]: 1 })
    await settle(100)
    expect([asked.some(option => option.say.includes('Secret') || option.same !== undefined), did, front()]).toEqual([
      false,
      [],
      'Open: Secret?\nTap to confirm',
    ])
  })

  it('runs a row the app keeps to itself when "choose this one" is said and it is still the row under the cursor, as a tap on it would', async () => {
    const did: string[] = []
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'secret', say: 'Secret', value: 'secret', private: true }],
      run: to => void did.push(to),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: { choose: async question => ({ [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }) },
    }
    const { fake } = world({ voice, home: () => ({ id: 'notes', view: () => list({ title: 'Notes', action: open }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect(did).toEqual(['secret'])
  })

  it('asks first when "choose this one" is said of a row the app keeps to itself on a list of an action that `action()` did not make: what the model is not told of, the shell holds to the same', async () => {
    const did: string[] = []
    const act = action({
      id: 'select',
      say: 'Select',
      risk: 'safe',
      targets: () => [{ id: 'draft', say: 'Draft', value: 'draft', private: true }],
      run: to => void did.push(to),
    })
    const copy = { ...act }
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: { choose: async question => ({ [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }) },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: copy }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([did, front()]).toEqual([[], 'Select: Draft?\nTap to confirm'])
  })

  it('asks the model when the words said are what the app has "choose this one" say and also the name of a rolling item with the ids of the row under the cursor, a row the app keeps to itself: which row is under the cursor decides nothing before the model is asked', async () => {
    const did: string[] = []
    let asked = 0
    const shown = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'report', say: 'Report', value: 'report', private: true }],
      run: to => void did.push(`shown ${to}`),
    })
    const rolled = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'report', say: 'Report', value: 'report' }],
      run: to => void did.push(`rolled ${to}`),
    })
    const voice: VoiceOptions = { transcribe: async () => 'Open: Report.', model: { choose: async () => (asked++, {}) } }
    const { fake, rolling } = world({
      voice,
      words: { choose: 'Open: Report' },
      home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: shown }) }),
    })
    rolling.add(rolled, 'report')
    await settle()
    await say(fake)
    await settle(100)
    expect([asked, did]).toEqual([1, []])
  })

  it.each(['say', 'hint', 'risk'] as const)(
    'goes back at "Go back!" on a list whose row under the cursor the app keeps to itself and whose action cannot give its %s just then: of such a row the shell reads only which it is',
    async what => {
      const open = action({
        id: 'open',
        say: 'Open',
        risk: 'safe',
        targets: () => [{ id: 'secret', say: 'Secret', value: 'secret', private: true }],
        run: () => {},
      })
      let armed = false
      Object.defineProperty(open, what, {
        get: () => {
          if (armed) throw new Error('not just now')
          return what === 'risk' ? 'safe' : 'Open'
        },
      })
      const voice: VoiceOptions = { transcribe: async () => 'Go back!' }
      const { fake, router } = world({ voice })
      router.open({ id: 'notes', view: () => list({ title: 'Notes', action: open }) })
      await settle()
      armed = true
      await say(fake)
      await settle(100)
      expect(router.current.id).toBe('people')
    },
  )

  it('says it is unavailable when a row is asked about and by the tap the row says something else and the action was given other work that hands on to its own: the tap runs nothing', async () => {
    const did: string[] = []
    let row = { id: 'draft', say: 'Publish draft', value: 'publish' }
    const act = action({ id: 'select', say: 'Select', risk: 'confirm', targets: () => [row], run: to => void did.push(to) })
    const voice: VoiceOptions = {
      transcribe: async () => 'the draft please',
      model: { choose: async question => ({ [question.options.find(option => option.say === 'Select: Publish draft')!.id]: 1 }) },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', actions: () => [act], view: () => text({ body: 'Reports' }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect(front()).toBe('Select: Publish draft?\nTap to confirm')
    row = { id: 'draft', say: 'Archive draft', value: 'archive' }
    const made = act.run
    Object.assign(act, { run: (target?: string) => Reflect.apply(made, act, [target]) })
    fake.tap()
    await settle()
    expect([did, front()]).toEqual([[], 'Not available here'])
  })

  it('does not ask about a row said by name over "Listening" when reading the work of its action, to hold the tap to it, began a new hold', async () => {
    const did: string[] = []
    const mine: { fake?: ReturnType<typeof world>['fake'] } = {}
    let armed = false
    const clear = action({
      id: 'clear',
      say: 'Clear',
      risk: 'confirm',
      targets: () => [{ id: 'old', say: 'Old notes', value: 'old' }],
      run: to => void did.push(to),
    })
    const made = clear.run
    Object.defineProperty(clear, 'run', {
      get: () => {
        if (armed) {
          armed = false
          mine.fake?.hold()
        }
        return made
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'the old notes please',
      model: {
        choose: async question => {
          armed = true
          return { [question.options.find(option => option.say === 'Clear: Old notes')!.id]: 1 }
        },
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'notes', actions: () => [clear], view: () => text({ body: 'Notes' }) }) })
    mine.fake = fake
    await settle()
    await say(fake)
    await settle(100)
    expect([armed, did, front().split(' ')[0], fake.mic]).toEqual([false, [], 'Listening', 'glasses'])
  })

  it.each(['say', 'hint', 'risk'] as const)(
    'goes back at "Go back!" on a list whose action no screen offers and cannot give its %s just then, also when the row under the cursor is one the model may know: what the action says, hints and asks is read only where the row is offered by its name too',
    async what => {
      const open = action({
        id: 'open',
        say: 'Open',
        risk: 'safe',
        targets: () => [{ id: 'soup', say: 'Soup', value: 'soup' }],
        run: () => {},
      })
      let armed = false
      Object.defineProperty(open, what, {
        get: () => {
          if (armed) throw new Error('not just now')
          return what === 'risk' ? 'safe' : 'Open'
        },
      })
      const voice: VoiceOptions = { transcribe: async () => 'Go back!' }
      const { fake, router } = world({ voice })
      router.open({ id: 'recipes', view: () => list({ title: 'Recipes', action: open }) })
      await settle()
      armed = true
      await say(fake)
      await settle(100)
      expect(router.current.id).toBe('people')
    },
  )

  it.each([
    ['one the app keeps to itself', true],
    ['one the model may know, on a list of an action no screen offers', false],
  ] as const)(
    'asks first before the row the model was asked about when "choose this one" is said of a row that is %s, and the app has put another action that says something else in the place of the action of the list while the model was at work',
    async (_what, kept) => {
      const did: string[] = []
      let answer: (votes: Record<string, number>) => void = () => {}
      let choose = ''
      const rows = () => [{ id: 'draft', say: 'Draft', value: 'draft', private: kept }]
      const preview = action({ id: 'select', say: 'Preview', risk: 'safe', targets: rows, run: to => void did.push(`preview ${to}`) })
      const archive = action({ id: 'select', say: 'Archive', risk: 'safe', targets: rows, run: to => void did.push(`archive ${to}`) })
      const view = list({ title: 'Reports', action: preview })
      const voice: VoiceOptions = {
        transcribe: async () => 'that one',
        model: {
          choose: question =>
            new Promise(done => {
              choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
              answer = done
            }),
        },
      }
      const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => view }) })
      await settle()
      await say(fake)
      await settle()
      Object.assign(view, { action: archive })
      answer({ [choose]: 1 })
      await settle(100)
      expect([did, front()]).toEqual([[], 'Preview: Draft?\nTap to confirm'])
    },
  )

  it.each([
    ['one the app keeps to itself', true],
    ['one the model may know, on a list of an action no screen offers', false],
  ] as const)(
    'asks first when "choose this one" is said of a row that is %s and the row came to ask first between the look the shell had at it and the look of the action that runs it',
    async (_what, kept) => {
      const did: string[] = []
      let asked = 0
      let armed = false
      let risk: 'confirm' | undefined
      const act = action({
        id: 'select',
        say: 'Select',
        risk: 'safe',
        targets: () => [{ id: 'draft', say: 'Draft', value: 'draft', private: kept, ...(risk ? { risk } : {}) }],
        blocked: () => {
          if (armed && ++asked === 2) risk = 'confirm'
          return null
        },
        run: to => void did.push(to),
      })
      const voice: VoiceOptions = {
        transcribe: async () => 'that one',
        model: {
          choose: async question => {
            armed = true
            return { [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }
          },
        },
      }
      const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
      await settle()
      await say(fake)
      await settle(100)
      expect([asked, did, front()]).toEqual([2, [], 'Select: Draft?\nTap to confirm'])
    },
  )

  it('runs, at the tap on a question, the work the action had when the question was put, when the app had given an action of `action()` work of its own and gives it other work before the tap', async () => {
    const did: string[] = []
    const act = action({
      id: 'select',
      say: 'Select',
      risk: 'confirm',
      targets: () => [{ id: 'draft', say: 'Draft', value: 'draft' }],
      run: () => {},
    })
    Object.assign(act, { run: async () => (did.push('publish'), { done: true }) })
    const voice: VoiceOptions = {
      transcribe: async () => 'the draft please',
      model: { choose: async question => ({ [question.options.find(option => option.say === 'Select: Draft')!.id]: 1 }) },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', actions: () => [act], view: () => text({ body: 'Reports' }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect(front()).toBe('Select: Draft?\nTap to confirm')
    Object.assign(act, { run: async () => (did.push('archive'), { done: true }) })
    fake.tap()
    await settle()
    expect(did).toEqual(['publish'])
  })

  it.each([
    ['a row said by name', 'the draft please', 'Select: Draft'],
    ['"choose this one"', 'that one', 'Choose this one'],
  ] as const)(
    'does not read the work of an action that `action()` did not make before the wearer has tapped the question, at %s: it is read once, at the tap, as on `main`',
    async (_what, words, option) => {
      const did: string[] = []
      let reads = 0
      const made = action({
        id: 'select',
        say: 'Select',
        risk: option === 'Choose this one' ? 'safe' : 'confirm',
        targets: () => [{ id: 'draft', say: 'Draft', value: 'draft' }],
        run: to => void did.push(to),
      })
      const { run, ...rest } = made
      const own = Object.defineProperty({ ...rest } as typeof made, 'run', { enumerable: true, get: () => (reads++, run) })
      const voice: VoiceOptions = {
        transcribe: async () => words,
        model: { choose: async question => ({ [question.options.find(found => found.say === option)!.id]: 1 }) },
      }
      const { fake, front } = world({
        voice,
        home: () => ({ id: 'reports', actions: () => [own], view: () => list({ title: 'Reports', action: own }) }),
      })
      await settle()
      await say(fake)
      await settle(100)
      expect([front(), reads, did]).toEqual(['Select: Draft?\nTap to confirm', 0, []])
      fake.tap()
      await settle()
      expect([reads, did]).toEqual([1, ['draft']])
    },
  )

  it('E22: asks first when "choose this one" is said of a row the model was also offered by its name, and the action of both came to say something else while the model was at work: what the model read is what the row is held to', async () => {
    const did: string[] = []
    let answer: (votes: Record<string, number>) => void = () => {}
    let choose = ''
    let label = 'Open'
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'soup', say: 'Soup', value: 'soup' }],
      run: to => void did.push(`${label} ${to}`),
    })
    Object.defineProperty(open, 'say', { get: () => label })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: question =>
          new Promise(done => {
            choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
            answer = done
          }),
      },
    }
    const { fake, front } = world({
      voice,
      home: () => ({ id: 'recipes', actions: () => [open], view: () => list({ title: 'Recipes', action: open }) }),
    })
    await settle()
    await say(fake)
    await settle()
    label = 'Delete'
    answer({ [choose]: 1 })
    await settle(100)
    expect([did, front()]).toEqual([[], 'Delete: Soup?\nTap to confirm'])
  })

  it.each([
    ['say something else', 'say', 'Archive: Draft?\nTap to confirm'],
    ['hint at something else', 'hint', 'Preview: Draft?\nTap to confirm'],
    ['ask less than it did', 'risk', 'Preview: Draft?\nTap to confirm'],
  ] as const)(
    'asks first when "choose this one" is said of a row on a list of an action no screen offers, and that action came to %s while the model was at work: what it said, hinted and asked is kept from before the model is asked, also where the model is told none of it',
    async (_what, changed, question) => {
      const did: string[] = []
      let answer: (votes: Record<string, number>) => void = () => {}
      let choose = ''
      const now = { say: 'Preview', hint: 'Shows it', risk: changed === 'risk' ? 'voice' : 'safe' }
      const act = action({
        id: 'select',
        say: 'Preview',
        risk: 'safe',
        targets: () => [{ id: 'draft', say: 'Draft', value: 'draft' }],
        run: to => void did.push(to),
      })
      for (const key of ['say', 'hint', 'risk'] as const) Object.defineProperty(act, key, { get: () => now[key] })
      const voice: VoiceOptions = {
        transcribe: async () => 'that one',
        model: {
          choose: question =>
            new Promise(done => {
              choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
              answer = done
            }),
        },
      }
      const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
      await settle()
      await say(fake)
      await settle()
      now[changed] = { say: 'Archive', hint: 'Removes it', risk: 'safe' }[changed]
      answer({ [choose]: 1 })
      await settle(100)
      expect([did, front()]).toEqual([[], question])
    },
  )

  it.each(['say', 'hint'] as const)(
    'runs a row the app keeps to itself when "Choose this one" is said in those words and the action of the list cannot give its %s, then or now: what cannot be read is the same as it was, and nothing fails on it',
    async what => {
      const did: string[] = []
      let armed = false
      const act = action({
        id: 'select',
        say: 'Select',
        risk: 'safe',
        targets: () => [{ id: 'draft', say: 'Draft', value: 'draft', private: true }],
        run: to => void did.push(to),
      })
      Object.defineProperty(act, what, {
        get: () => {
          if (armed) throw new Error('not just now')
          return what === 'say' ? 'Select' : undefined
        },
      })
      const voice: VoiceOptions = { transcribe: async () => 'Choose this one.' }
      const { fake } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
      await settle()
      armed = true
      await say(fake)
      await settle(100)
      expect(did).toEqual(['draft'])
    },
  )

  it('goes back at "Go back!" on a list whose action cannot say what it is called just then, though another action of its name can be reached and offers the row by its name: the two are then not one choice, and nothing fails', async () => {
    const rows = () => [{ id: 'soup', say: 'Soup', value: 'soup' }]
    const shown = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: () => {} })
    const reached = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: () => {} })
    let armed = false
    Object.defineProperty(shown, 'say', {
      get: () => {
        if (armed) throw new Error('not just now')
        return 'Open'
      },
    })
    const voice: VoiceOptions = { transcribe: async () => 'Go back!' }
    const { fake, router } = world({ voice })
    router.open({ id: 'recipes', actions: () => [reached], view: () => list({ title: 'Recipes', action: shown }) })
    await settle()
    armed = true
    await say(fake)
    await settle(100)
    expect(router.current.id).toBe('people')
  })

  it('asks first when "choose this one" is said and the action of the list could not give its hint when the model was asked, and can by the time it answers: nothing earlier is there to hold it to', async () => {
    const did: string[] = []
    let answer: (votes: Record<string, number>) => void = () => {}
    let choose = ''
    let armed = false
    const act = action({
      id: 'select',
      say: 'Select',
      risk: 'safe',
      targets: () => [{ id: 'draft', say: 'Draft', value: 'draft' }],
      run: to => void did.push(to),
    })
    Object.defineProperty(act, 'hint', {
      get: () => {
        if (armed) throw new Error('not just now')
        return 'Sends it to everyone'
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: question =>
          new Promise(done => {
            choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
            answer = done
          }),
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
    await settle()
    armed = true
    await say(fake)
    await settle()
    armed = false
    answer({ [choose]: 1 })
    await settle(100)
    expect([did, front()]).toEqual([[], 'Select: Draft?\nTap to confirm'])
  })

  it('goes back at "Go back!" when the action that offers the row of the list by its name cannot say what it asks just then: whether the two are one choice is then left open, and nothing fails', async () => {
    const rows = () => [{ id: 'soup', say: 'Soup', value: 'soup' }]
    const shown = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: () => {} })
    const reached = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: () => {} })
    let armed = false
    Object.defineProperty(reached, 'risk', {
      get: () => {
        if (armed) throw new Error('not just now')
        return 'safe'
      },
    })
    const voice: VoiceOptions = { transcribe: async () => 'Go back!' }
    const { fake, router } = world({ voice })
    router.open({ id: 'recipes', actions: () => [reached], view: () => list({ title: 'Recipes', action: shown }) })
    await settle()
    armed = true
    await say(fake)
    await settle(100)
    expect(router.current.id).toBe('people')
  })

  it.each([
    ['what it asks', 'risk'],
    ['whether the app keeps it to itself', 'private'],
  ] as const)(
    'runs the row at the tap on a question though the row cannot say %s by then: the tap is held to what the question said, and that is all that is read for it',
    async (_what, key) => {
      const did: string[] = []
      let armed = false
      const row = { id: 'draft', say: 'Draft', value: 'draft' }
      Object.defineProperty(row, key, {
        enumerable: true,
        get: () => {
          if (armed) throw new Error('not just now')
          return undefined
        },
      })
      const act = action({ id: 'select', say: 'Select', risk: 'confirm', targets: () => [row], run: to => void did.push(to) })
      const voice: VoiceOptions = {
        transcribe: async () => 'the draft please',
        model: { choose: async question => ({ [question.options.find(option => option.say === 'Select: Draft')!.id]: 1 }) },
      }
      const { fake, front } = world({ voice, home: () => ({ id: 'reports', actions: () => [act], view: () => text({ body: 'Reports' }) }) })
      await settle()
      await say(fake)
      await settle(100)
      expect(front()).toBe('Select: Draft?\nTap to confirm')
      armed = true
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      fake.tap()
      await settle()
      expect([did, errors.mock.calls]).toEqual([['draft'], []])
    },
  )

  it('runs nothing, and says only that it is not available, when "choose this one" is said and the row the action has by then cannot say what it is called: it is not the row the model was told of, and the question about it cannot be written', async () => {
    const did: string[] = []
    let armed = false
    const act = action({
      id: 'select',
      say: 'Select',
      risk: 'safe',
      targets: () => [{ id: 'draft', say: 'Draft', value: 'draft' }],
      run: to => void did.push(to),
    })
    const listed = act.targets
    Object.assign(act, {
      targets: () =>
        armed
          ? [
              {
                id: 'draft',
                private: false,
                get say(): string {
                  throw new Error('marker of something private')
                },
              },
            ]
          : listed(),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          armed = true
          return { [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }
        },
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
    await settle()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    await say(fake)
    await settle(100)
    expect([did, errors.mock.calls, front()]).toEqual([[], [], 'Not available here'])
  })

  it('goes back at "Go back." on a list whose row under the cursor, one the app keeps to itself, cannot say what it is called any more: what cannot be read of the row is kept as not given', async () => {
    let armed = false
    const row = {
      id: 'secret',
      private: true,
      get say(): string {
        if (armed) throw new Error('not just now')
        return 'Secret'
      },
    }
    const own: Action = {
      id: 'open',
      say: 'Open',
      risk: 'safe',
      blocked: () => null,
      targets: () => [row],
      run: async () => ({ done: true }),
    }
    const voice: VoiceOptions = { transcribe: async () => 'Go back.' }
    const { fake, router } = world({ voice })
    router.open({ id: 'notes', view: () => list({ title: 'Notes', action: own }) })
    await settle()
    armed = true
    await say(fake)
    await settle(100)
    expect(router.current.id).toBe('people')
  })

  it('runs nothing at the tap on a question, and says only that it is not available, when the row cannot say by then what it is called: what the app threw is written nowhere', async () => {
    const did: string[] = []
    let armed = false
    const row = {
      id: 'draft',
      value: 'draft',
      private: true,
      get say(): string {
        if (armed) throw new Error('marker of something private')
        return 'Draft'
      },
    }
    const act = action({ id: 'select', say: 'Select', risk: 'confirm', targets: () => [row], run: to => void did.push(to) })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: { choose: async question => ({ [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }) },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect(front()).toBe('Select: Draft?\nTap to confirm')
    armed = true
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    fake.tap()
    await settle(100)
    expect([did, errors.mock.calls, front()]).toEqual([[], [], 'Not available here'])
  })

  it('runs nothing, and says only that it is not available, when "choose this one" is said and the action of the list could say what it is called when the model was asked and cannot by the time it answers: the question that would be put cannot be written', async () => {
    const did: string[] = []
    let answer: (votes: Record<string, number>) => void = () => {}
    let choose = ''
    let armed = false
    const act = action({
      id: 'select',
      say: 'Select',
      risk: 'safe',
      targets: () => [{ id: 'draft', say: 'Draft', value: 'draft' }],
      run: to => void did.push(to),
    })
    Object.defineProperty(act, 'say', {
      get: () => {
        if (armed) throw new Error('marker of something private')
        return 'Select'
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: question =>
          new Promise(done => {
            choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
            answer = done
          }),
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
    await settle()
    await say(fake)
    await settle()
    armed = true
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    answer({ [choose]: 1 })
    await settle(100)
    expect([did, errors.mock.calls, front()]).toEqual([[], [], 'Not available here'])
  })

  it('asks first when "choose this one" is said and the row cannot say what it asks when the action that runs it looks: what cannot be read is not what the model was told, and nothing is written of what the app threw', async () => {
    const did: string[] = []
    let asked = 0
    let armed = false
    let broken = false
    const row = {
      id: 'draft',
      say: 'Draft',
      value: 'draft',
      get risk(): undefined {
        if (broken) throw new Error('marker of something private')
        return undefined
      },
    }
    const act = action({
      id: 'select',
      say: 'Select',
      risk: 'safe',
      targets: () => (broken ? [row] : [{ id: 'draft', say: 'Draft', value: 'draft' }]),
      blocked: () => {
        if (armed && ++asked === 2) broken = true
        return null
      },
      run: to => void did.push(to),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          armed = true
          return { [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }
        },
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
    await settle()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    await say(fake)
    await settle(100)
    expect([asked, did, errors.mock.calls, front()]).toEqual([2, [], [], 'Select: Draft?\nTap to confirm'])
  })

  it('runs nothing at the tap on a question, and says only that it is not available, when the action cannot say by then what it is called', async () => {
    const did: string[] = []
    let armed = false
    const act = action({
      id: 'select',
      say: 'Select',
      risk: 'confirm',
      targets: () => [{ id: 'draft', say: 'Draft', value: 'draft' }],
      run: to => void did.push(to),
    })
    Object.defineProperty(act, 'say', {
      get: () => {
        if (armed) throw new Error('marker of something private')
        return 'Select'
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: { choose: async question => ({ [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }) },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect(front()).toBe('Select: Draft?\nTap to confirm')
    armed = true
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    fake.tap()
    await settle(100)
    expect([did, errors.mock.calls, front()]).toEqual([[], [], 'Not available here'])
  })

  it('runs nothing, and says only that it is not available, when "choose this one" is said and the action cannot give its work when the shell looks whether `action()` made it', async () => {
    const did: string[] = []
    let armed = false
    const act = action({
      id: 'select',
      say: 'Select',
      risk: 'safe',
      targets: () => [{ id: 'draft', say: 'Draft', value: 'draft' }],
      run: to => void did.push(to),
    })
    const made = act.run
    Object.defineProperty(act, 'run', {
      get: () => {
        if (armed) throw new Error('marker of something private')
        return made
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          armed = true
          return { [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }
        },
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
    await settle()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    await say(fake)
    await settle(100)
    expect([did, errors.mock.calls, front()]).toEqual([[], [], 'Not available here'])
  })

  it('says only that it is not available when "choose this one" is said of a row the app keeps to itself that cannot say what it is called, when the model is asked or when it answers: nothing fails on reading it, and the question about it cannot be written', async () => {
    const did: string[] = []
    let armed = false
    const row = {
      id: 'secret',
      private: true,
      get say(): string {
        if (armed) throw new Error('marker of something private')
        return 'Secret'
      },
    }
    const own: Action = {
      id: 'open',
      say: 'Open',
      risk: 'safe',
      blocked: () => null,
      targets: () => [row],
      run: async to => (did.push(to ?? ''), { done: true }),
    }
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: { choose: async question => ({ [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }) },
    }
    const { fake, front, router } = world({ voice })
    router.open({ id: 'notes', view: () => list({ title: 'Notes', action: own }) })
    await settle()
    armed = true
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    await say(fake)
    await settle(100)
    expect([did, errors.mock.calls, front()]).toEqual([[], [], 'Not available here'])
  })

  it('asks first when "choose this one" is said and reading what the row is called, as the action that runs it looks, made the row ask first: what the row asks is read after what it says', async () => {
    const did: string[] = []
    let asked = 0
    let armed = false
    let late = false
    let risk: 'confirm' | undefined
    const row = {
      id: 'draft',
      value: 'draft',
      get say(): string {
        if (late) risk = 'confirm'
        return 'Draft'
      },
      get risk(): 'confirm' | undefined {
        return risk
      },
    }
    const act = action({
      id: 'select',
      say: 'Select',
      risk: 'safe',
      targets: () => (late ? [row] : [{ id: 'draft', say: 'Draft', value: 'draft' }]),
      blocked: () => {
        if (armed && ++asked === 2) late = true
        return null
      },
      run: to => void did.push(to),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          armed = true
          return { [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }
        },
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([asked, did, front()]).toEqual([2, [], 'Select: Draft?\nTap to confirm'])
  })

  it('asks first before the row the model was asked about, and writes nothing of what the app threw, when "choose this one" is said and the action the app has put in the place of the action of the list cannot say what it is named', async () => {
    const did: string[] = []
    let answer: (votes: Record<string, number>) => void = () => {}
    let choose = ''
    const rows = () => [{ id: 'draft', say: 'Draft', value: 'draft' }]
    const preview = action({ id: 'select', say: 'Preview', risk: 'safe', targets: rows, run: to => void did.push(`preview ${to}`) })
    const other = action({ id: 'select', say: 'Preview', risk: 'safe', targets: rows, run: to => void did.push(`other ${to}`) })
    Object.defineProperty(other, 'id', {
      get: () => {
        throw new Error('marker of something private')
      },
    })
    const view = list({ title: 'Reports', action: preview })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: question =>
          new Promise(done => {
            choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
            answer = done
          }),
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => view }) })
    await settle()
    await say(fake)
    await settle()
    Object.assign(view, { action: other })
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    answer({ [choose]: 1 })
    await settle(100)
    expect([did, errors.mock.calls, front()]).toEqual([[], [], 'Preview: Draft?\nTap to confirm'])
  })

  it('E22: goes back at "Go back." without reading what the action of the list hints: what is said in the very words of something else is that, and nothing of the row under the cursor is read for it', async () => {
    let reads = 0
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'soup', say: 'Soup', value: 'soup' }],
      run: () => {},
    })
    for (const key of ['say', 'hint', 'risk'] as const) {
      const kept = open[key]
      Object.defineProperty(open, key, { get: () => (reads++, kept) })
    }
    const voice: VoiceOptions = { transcribe: async () => 'Go back.' }
    const { fake, router } = world({ voice })
    router.open({ id: 'recipes', view: () => list({ title: 'Recipes', action: open }) })
    await settle()
    reads = 0
    await say(fake)
    await settle(100)
    expect([router.current.id, reads]).toEqual(['people', 0])
  })

  it('says it is unavailable at the tap on a question about an action with no rows when the action says something else by then: what is confirmed is what was on show', async () => {
    const did: string[] = []
    let label = 'Preview'
    const act = action({ id: 'act', say: 'Preview', risk: 'confirm', run: () => void did.push(label) })
    Object.defineProperty(act, 'say', { get: () => label })
    const voice: VoiceOptions = {
      transcribe: async () => 'the preview please',
      model: { choose: async question => ({ [question.options.find(option => option.say === 'Preview')!.id]: 1 }) },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', actions: () => [act], view: () => text({ body: 'Reports' }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect(front()).toBe('Preview?\nTap to confirm')
    label = 'Archive'
    fake.tap()
    await settle()
    expect([did, front()]).toEqual([[], 'Not available here'])
    fake.tap()
    await settle()
    expect(did).toEqual([])
  })

  it('goes back at "Go back." without reading what the row under the cursor is called, a row the app keeps to itself: a name that does something in the app when it is read does it for no other command', async () => {
    const mine: { router?: Router } = {}
    let armed = false
    let reads = 0
    const row = {
      id: 'secret',
      private: true,
      get say(): string {
        if (armed) {
          reads++
          mine.router?.open({ id: 'elsewhere', view: () => text({ body: 'Elsewhere' }) })
        }
        return 'Secret'
      },
    }
    const own: Action = {
      id: 'open',
      say: 'Open',
      risk: 'safe',
      blocked: () => null,
      targets: () => [row],
      run: async () => ({ done: true }),
    }
    const voice: VoiceOptions = { transcribe: async () => 'Go back.' }
    const { fake, router } = world({ voice })
    mine.router = router
    router.open({ id: 'notes', view: () => list({ title: 'Notes', action: own }) })
    await settle()
    armed = true
    await say(fake)
    await settle(100)
    expect([reads, router.current.id]).toEqual([0, 'people'])
  })

  it('asks first when "choose this one" is said and reading what the row asks, as the action that runs it looks, made the row say something else: what the row asks is read before and after what it says, and must be the same', async () => {
    const did: string[] = []
    let asked = 0
    let armed = false
    let late = false
    let label = 'Preview draft'
    const row = {
      id: 'draft',
      value: 'draft',
      get say(): string {
        return label
      },
      get risk(): undefined {
        if (late) label = 'Publish draft'
        return undefined
      },
    }
    const act = action({
      id: 'select',
      say: 'Select',
      risk: 'safe',
      targets: () => (late ? [row] : [{ id: 'draft', say: 'Preview draft', value: 'draft' }]),
      blocked: () => {
        if (armed && ++asked === 2) late = true
        return null
      },
      run: to => void did.push(to),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: async question => {
          armed = true
          return { [question.options.find(option => option.say === 'Choose this one')!.id]: 1 }
        },
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => list({ title: 'Reports', action: act }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([asked, did, front()]).toEqual([2, [], 'Select: Publish draft?\nTap to confirm'])
  })

  it('asks first before the row the model was asked about, and writes nothing of what the app threw, when "choose this one" is said and the list on show cannot give its action by the time the answer comes', async () => {
    const did: string[] = []
    let answer: (votes: Record<string, number>) => void = () => {}
    let choose = ''
    let armed = false
    const preview = action({
      id: 'select',
      say: 'Preview',
      risk: 'safe',
      targets: () => [{ id: 'draft', say: 'Draft', value: 'draft' }],
      run: to => void did.push(to),
    })
    const view = list({ title: 'Reports', action: preview })
    Object.defineProperty(view, 'action', {
      get: () => {
        if (armed) throw new Error('marker of something private')
        return preview
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: question =>
          new Promise(done => {
            choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
            answer = done
          }),
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => view }) })
    await settle()
    await say(fake)
    await settle()
    armed = true
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    answer({ [choose]: 1 })
    await settle(100)
    expect([did, errors.mock.calls, front()]).toEqual([[], [], 'Preview: Draft?\nTap to confirm'])
  })

  it('reads nothing more of the screen that was left when the app went back as the row under the cursor was asked which it is: the command is over, and the model is not asked', async () => {
    const mine: { router?: Router } = {}
    let armed = false
    let after = 0
    let asked = 0
    const row = {
      say: 'Soup',
      private: false,
      get id(): string {
        if (armed) {
          armed = false
          mine.router?.back()
        }
        return 'soup'
      },
    }
    const own: Action = {
      id: 'open',
      say: 'Open',
      risk: 'safe',
      get hint(): string {
        if (mine.router?.current.id === 'people') after++
        return 'Opens it'
      },
      blocked: () => null,
      targets: () => [row],
      run: async () => ({ done: true }),
    }
    const voice: VoiceOptions = { transcribe: async () => 'pick the highlighted entry', model: { choose: async () => (asked++, {}) } }
    const { fake, router } = world({ voice })
    mine.router = router
    router.open({ id: 'recipes', view: () => list({ title: 'Recipes', action: own }) })
    await settle()
    armed = true
    await say(fake)
    await settle(100)
    expect([router.current.id, asked, after]).toEqual(['people', 0, 0])
  })

  it('says it is unavailable at the tap on a question when reading what the action says, to hold the tap to the question, made the row say something else: everything the tap is held to is read twice over, and must be the same both times', async () => {
    const did: string[] = []
    let armed = false
    let label = 'Preview draft'
    const row = {
      id: 'draft',
      value: 'draft',
      get say(): string {
        return label
      },
    }
    const act = action({ id: 'select', say: 'Select', risk: 'confirm', targets: () => [row], run: () => void did.push(label) })
    Object.defineProperty(act, 'say', {
      get: () => {
        if (armed) label = 'Publish draft'
        return 'Select'
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'the draft please',
      model: { choose: async question => ({ [question.options.find(option => option.say === 'Select: Preview draft')!.id]: 1 }) },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', actions: () => [act], view: () => text({ body: 'Reports' }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect(front()).toBe('Select: Preview draft?\nTap to confirm')
    armed = true
    fake.tap()
    await settle()
    expect([did, front()]).toEqual([[], 'Not available here'])
  })

  it('goes back at "Go back." on a list whose row under the cursor can say only once whether the app keeps it to itself: it is asked that once, for what the model is told of the screen, as on `main`, and not again for a command that is something else', async () => {
    let armed = false
    let reads = 0
    const row = {
      id: 'secret',
      say: 'Secret',
      get private(): boolean {
        if (armed && ++reads > 1) throw new Error('marker of something private')
        return true
      },
    }
    const own: Action = {
      id: 'open',
      say: 'Open',
      risk: 'safe',
      blocked: () => null,
      targets: () => [row],
      run: async () => ({ done: true }),
    }
    const voice: VoiceOptions = { transcribe: async () => 'Go back.' }
    const { fake, router } = world({ voice })
    router.open({ id: 'notes', view: () => list({ title: 'Notes', action: own }) })
    await settle()
    armed = true
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    await say(fake)
    await settle(100)
    expect([reads, errors.mock.calls, router.current.id]).toEqual([1, [], 'people'])
  })

  it('reads nothing more of the screen that was left when the app went back as the action of the list was asked what it says: the rest of what the row would be held to is left unread', async () => {
    const mine: { router?: Router } = {}
    let armed = false
    let after = 0
    let asked = 0
    const own: Action = {
      id: 'open',
      get say(): string {
        if (armed) {
          armed = false
          mine.router?.back()
        }
        return 'Open'
      },
      risk: 'safe',
      get hint(): string {
        if (mine.router?.current.id === 'people') after++
        return 'Opens it'
      },
      blocked: () => null,
      targets: () => [{ id: 'soup', say: 'Soup', private: false }],
      run: async () => ({ done: true }),
    }
    const voice: VoiceOptions = { transcribe: async () => 'pick the highlighted entry', model: { choose: async () => (asked++, {}) } }
    const { fake, router } = world({ voice })
    mine.router = router
    router.open({ id: 'recipes', view: () => list({ title: 'Recipes', action: own }) })
    await settle()
    armed = true
    await say(fake)
    await settle(100)
    expect([router.current.id, asked, after]).toEqual(['people', 0, 0])
  })

  it('reads nothing more of the action when the tap on a question found the row changed and the app left the screen before the shell could ask again: the question that would be put is of a screen that is gone', async () => {
    const mine: { router?: Router } = {}
    const did: string[] = []
    let armed = false
    let after = 0
    let label = 'Preview draft'
    const row = {
      id: 'draft',
      value: 'draft',
      get say(): string {
        if (armed) {
          armed = false
          label = 'Publish draft'
          queueMicrotask(() => mine.router?.open({ id: 'elsewhere', view: () => text({ body: 'Elsewhere' }) }))
        }
        return label
      },
    }
    const act = action({ id: 'select', say: 'Select', risk: 'confirm', targets: () => [row], run: to => void did.push(to) })
    Object.defineProperty(act, 'say', { get: () => (mine.router?.current.id === 'elsewhere' && after++, 'Select') })
    const voice: VoiceOptions = {
      transcribe: async () => 'the draft please',
      model: { choose: async question => ({ [question.options.find(option => option.say === 'Select: Preview draft')!.id]: 1 }) },
    }
    const { fake, front, router } = world({
      voice,
      home: () => ({ id: 'reports', actions: () => [act], view: () => text({ body: 'Reports' }) }),
    })
    mine.router = router
    await settle()
    await say(fake)
    await settle(100)
    expect(front()).toBe('Select: Preview draft?\nTap to confirm')
    armed = true
    fake.tap()
    await settle()
    expect([did, after, router.current.id]).toEqual([[], 0, 'elsewhere'])
  })

  it('reads nothing more of the screen that was left when the app went back as the row under the cursor was asked what it asks: what its action asks, which would stand in for it, is left unread', async () => {
    const mine: { router?: Router } = {}
    let armed = false
    let after = 0
    let asked = 0
    const row = {
      id: 'soup',
      say: 'Soup',
      private: false,
      get risk(): undefined {
        if (armed) {
          armed = false
          mine.router?.back()
        }
        return undefined
      },
    }
    const own: Action = {
      id: 'open',
      say: 'Open',
      get risk(): 'safe' {
        if (mine.router?.current.id === 'people') after++
        return 'safe'
      },
      blocked: () => null,
      targets: () => [row],
      run: async () => ({ done: true }),
    }
    const voice: VoiceOptions = { transcribe: async () => 'pick the highlighted entry', model: { choose: async () => (asked++, {}) } }
    const { fake, router } = world({ voice })
    mine.router = router
    router.open({ id: 'recipes', view: () => list({ title: 'Recipes', action: own }) })
    await settle()
    armed = true
    await say(fake)
    await settle(100)
    expect([router.current.id, asked, after]).toEqual(['people', 0, 0])
  })

  it('tells the model nothing of the row under the cursor when the app came to keep it to itself as the shell read what the row would be held to: what it had written of the row for the model is taken out before the model is asked (E6)', async () => {
    let kept = false
    let armed = false
    let told: { screen?: string; options: Array<{ say: string; same?: string }> } | undefined
    const row = {
      id: 'soup',
      say: 'Grandmother soup',
      get private(): boolean {
        return kept
      },
    }
    const own: Action = {
      id: 'open',
      say: 'Open',
      get risk(): 'safe' {
        if (armed) kept = true
        return 'safe'
      },
      blocked: () => null,
      targets: () => [row],
      run: async () => ({ done: true }),
    }
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => ((told = question), {}) },
    }
    const { fake, router } = world({ voice })
    router.open({ id: 'recipes', context: () => 'Recipes of the family', view: () => list({ title: 'Recipes', action: own }) })
    await settle()
    armed = true
    await say(fake)
    await settle(100)
    expect([told?.screen, JSON.stringify(told).includes('Grandmother'), told?.options.some(option => option.same !== undefined)]).toEqual([
      'Recipes of the family',
      false,
      false,
    ])
  })

  it('runs nothing, and says only that it is not available, when "choose this one" is said, the app has put another action in the place of the action of the list, and the action that was there cannot say whether it is blocked: what it threw is written nowhere', async () => {
    const did: string[] = []
    let answer: (votes: Record<string, number>) => void = () => {}
    let choose = ''
    let armed = false
    const rows = () => [{ id: 'draft', say: 'Draft', value: 'draft' }]
    const preview = action({
      id: 'select',
      say: 'Preview',
      risk: 'safe',
      targets: rows,
      blocked: () => {
        if (armed) throw new Error('marker of something private')
        return null
      },
      run: to => void did.push(`preview ${to}`),
    })
    const archive = action({ id: 'select', say: 'Archive', risk: 'safe', targets: rows, run: to => void did.push(`archive ${to}`) })
    const view = list({ title: 'Reports', action: preview })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: question =>
          new Promise(done => {
            choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
            answer = done
          }),
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'reports', view: () => view }) })
    await settle()
    await say(fake)
    await settle()
    Object.assign(view, { action: archive })
    armed = true
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    answer({ [choose]: 1 })
    await settle(100)
    expect([did, errors.mock.calls, front()]).toEqual([[], [], 'Not available here'])
  })

  it('counts "choose this one" with the row by name when the action that offers the row by its name has an empty hint and the action of the list has none: no hint and an empty one tell the model the same', async () => {
    const did: string[] = []
    const rows = () => [{ id: 'soup', say: 'Soup', value: 'soup' }]
    const shown = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`shown ${to}`) })
    const named = action({ id: 'open', say: 'Open', risk: 'safe', hint: '', targets: rows, run: to => void did.push(`named ${to}`) })
    const voice: VoiceOptions = {
      transcribe: async () => 'open that',
      model: {
        choose: async question => {
          const id = (say: string) => question.options.find(option => option.say === say)!.id
          return { [id('Choose this one')]: 0.5, [id('Open: Soup')]: 0.5 }
        },
      },
    }
    const { fake } = world({
      voice,
      home: () => ({ id: 'recipes', actions: () => [named], view: () => list({ title: 'Recipes', action: shown }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect(did).toEqual(['shown soup'])
  })

  it('tells the model which row is under the cursor again at the next command, when the row that was there at the one before was one the app keeps to itself: what was taken out for that question is not taken out of the next', async () => {
    const told: Array<string | undefined> = []
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [
        { id: 'secret', say: 'Secret', value: 'secret', private: true },
        { id: 'soup', say: 'Soup', value: 'soup' },
      ],
      run: () => {},
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => (told.push(question.screen), {}) },
    }
    const { fake } = world({ voice, home: () => ({ id: 'recipes', view: () => list({ title: 'Recipes', action: open }) }) })
    await settle()
    await say(fake)
    await settle(100)
    fake.tap()
    await settle()
    fake.down()
    await settle()
    await say(fake)
    await settle(100)
    expect(told).toEqual([undefined, 'Selected: Soup'])
  })

  it('tells the model nothing of a row that the app came to keep to itself as the shell read what the row would be held to, also where the row was offered by its name: the option that named it is taken out with the line that said it is under the cursor (E6)', async () => {
    let kept = false
    let armed = false
    let told = ''
    const row = {
      id: 'soup',
      say: 'Grandmother soup',
      get private(): boolean {
        return kept
      },
    }
    const own: Action = {
      id: 'open',
      say: 'Open',
      get risk(): 'safe' {
        if (armed) kept = true
        return 'safe'
      },
      blocked: () => null,
      targets: () => [row],
      run: async () => ({ done: true }),
    }
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => ((told = JSON.stringify(question)), {}) },
    }
    const { fake, router } = world({ voice })
    router.open({ id: 'recipes', actions: () => [own], view: () => list({ title: 'Recipes', action: own }) })
    await settle()
    let before = ''
    armed = false
    await say(fake)
    await settle(100)
    before = told
    fake.tap()
    await settle()
    armed = true
    await say(fake)
    await settle(100)
    expect([before.includes('Open: Grandmother soup'), told.includes('Grandmother'), told.includes('"same"')]).toEqual([true, false, false])
  })

  it('tells the model of an agent of the app nothing of a row that the app came to keep to itself as the row was read for that agent: a navigator the app puts among its agents takes the line out as the shell does (E6)', async () => {
    let kept = false
    let armed = false
    let told = ''
    const row = {
      id: 'soup',
      say: 'Grandmother soup',
      get private(): boolean {
        return kept
      },
    }
    const own: Action = {
      id: 'open',
      say: 'Open',
      get risk(): 'safe' {
        if (armed) kept = true
        return 'safe'
      },
      blocked: () => null,
      targets: () => [row],
      run: async () => ({ done: true }),
    }
    const second = navigator({ choose: async question => ((told = JSON.stringify(question)), {}) })
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [heard => ((armed = true), second(heard))],
    }
    const { fake, router } = world({ voice })
    router.open({ id: 'recipes', context: () => 'Recipes of the family', view: () => list({ title: 'Recipes', action: own }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([told.includes('Recipes of the family'), told.includes('Grandmother')]).toEqual([true, false])
  })

  it('goes back once when the row under the cursor, asked whether the app keeps it to itself, went back, though the action that offers it by its name would go back again when asked what it asks: nothing of that action is read once the command is over', async () => {
    const mine: { router?: Router } = {}
    let armed = false
    let reads = 0
    const row = {
      id: 'soup',
      say: 'Soup',
      get private(): boolean {
        if (armed && ++reads === 2) mine.router?.back()
        return false
      },
    }
    const shown: Action = {
      id: 'open',
      say: 'Open',
      risk: 'safe',
      blocked: () => null,
      targets: () => [row],
      run: async () => ({ done: true }),
    }
    const named: Action = {
      id: 'open',
      say: 'Open',
      risk: 'safe',
      blocked: () => null,
      targets: () => [
        {
          id: 'soup',
          say: 'Soup',
          private: false,
          get risk(): undefined {
            if (armed) mine.router?.back()
            return undefined
          },
        },
      ],
      run: async () => ({ done: true }),
    }
    const voice: VoiceOptions = { transcribe: async () => 'pick the highlighted entry', model: { choose: async () => ({}) } }
    const { fake, router } = world({ voice })
    mine.router = router
    router.open({ id: 'kitchen', view: () => text({ body: 'Kitchen' }) })
    router.open({ id: 'recipes', actions: () => [named], view: () => list({ title: 'Recipes', action: shown }) })
    await settle()
    armed = true
    await say(fake)
    await settle(100)
    expect(router.current.id).toBe('kitchen')
  })

  it('reads nothing more of the screen that was left when the row offered by its name went back as it was asked what it asks: what its action asks in its stead is left unread', async () => {
    const mine: { router?: Router } = {}
    let armed = false
    let after = 0
    const shown = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'soup', say: 'Soup', value: 'soup' }],
      run: () => {},
    })
    const named: Action = {
      id: 'open',
      say: 'Open',
      get risk(): 'safe' {
        if (mine.router?.current.id === 'people') after++
        return 'safe'
      },
      blocked: () => null,
      targets: () => [
        {
          id: 'soup',
          say: 'Soup',
          private: false,
          get risk(): undefined {
            if (armed) {
              armed = false
              mine.router?.back()
            }
            return undefined
          },
        },
      ],
      run: async () => ({ done: true }),
    }
    const voice: VoiceOptions = { transcribe: async () => 'open that', model: { choose: async () => ({}) } }
    const { fake, router } = world({ voice })
    mine.router = router
    router.open({ id: 'recipes', actions: () => [named], view: () => list({ title: 'Recipes', action: shown }) })
    await settle()
    armed = true
    await say(fake)
    await settle(100)
    expect([router.current.id, after]).toEqual(['people', 0])
  })

  it('runs the row on show when the vote was split between "choose this one" and the row by name, and the app has put in the place of the action of both another that is the same but for having no hint where that one had an empty one: no hint and an empty one are the same when the row is run too', async () => {
    const did: string[] = []
    let answer: (votes: Record<string, number>) => void = () => {}
    let ids = { choose: '', named: '' }
    const rows = () => [{ id: 'soup', say: 'Soup', value: 'soup' }]
    const first = action({ id: 'open', say: 'Open', risk: 'safe', hint: '', targets: rows, run: to => void did.push(to) })
    const second = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(to) })
    let now = first
    const view = list({ title: 'Recipes', action: first })
    const voice: VoiceOptions = {
      transcribe: async () => 'open that',
      model: {
        choose: question =>
          new Promise(done => {
            const id = (say: string) => question.options.find(option => option.say === say)?.id ?? ''
            ids = { choose: id('Choose this one'), named: id('Open: Soup') }
            answer = done
          }),
      },
    }
    const { fake } = world({ voice, home: () => ({ id: 'recipes', actions: () => [now], view: () => view }) })
    await settle()
    await say(fake)
    await settle()
    now = second
    Object.assign(view, { action: second })
    answer({ [ids.choose]: 0.5, [ids.named]: 0.5 })
    await settle(100)
    expect(did).toEqual(['soup'])
  })

  it('takes the words at their word when they are what the app has "choose this one" say and the name of the row, and the row turned out to be kept as it was read, so that its name is out of the question: one meaning is left, and no model is asked', async () => {
    const did: string[] = []
    let asked = 0
    let kept = false
    let armed = false
    const row = {
      id: 'soup',
      say: 'Soup',
      get private(): boolean {
        return kept
      },
    }
    const own: Action = {
      id: 'open',
      say: 'Open',
      get risk(): 'safe' {
        if (armed) kept = true
        return 'safe'
      },
      blocked: () => null,
      targets: () => [row],
      run: async to => (did.push(to ?? ''), { done: true }),
    }
    const voice: VoiceOptions = { transcribe: async () => 'Open Soup.', model: { choose: async () => (asked++, {}) } }
    const { fake, front, router } = world({ voice, words: { choose: 'Open Soup' } })
    router.open({ id: 'recipes', actions: () => [own], view: () => list({ title: 'Recipes', action: own }) })
    await settle()
    armed = true
    await say(fake)
    await settle(100)
    expect([asked, did, front()]).toEqual([0, [], 'Open: Soup?\nTap to confirm'])
  })

  it('asks the model all the same when the row that turned out to be kept cannot say which it is any more: what is taken out of the question is found by what the question already holds', async () => {
    let asked = 0
    let kept = false
    let armed = false
    const row = {
      say: 'Soup',
      get id(): string {
        if (kept) throw new Error('not just now')
        return 'soup'
      },
      get private(): boolean {
        return kept
      },
    }
    const own: Action = {
      id: 'open',
      say: 'Open',
      get risk(): 'safe' {
        if (armed) kept = true
        return 'safe'
      },
      blocked: () => null,
      targets: () => [row],
      run: async () => ({ done: true }),
    }
    let told = ''
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => (asked++, (told = JSON.stringify(question)), {}) },
    }
    const { fake, router } = world({ voice })
    router.open({ id: 'recipes', actions: () => [own], view: () => list({ title: 'Recipes', action: own }) })
    await settle()
    armed = true
    await say(fake)
    await settle(100)
    expect([asked, told.includes('Soup')]).toEqual([1, false])
  })

  it('leaves what an agent of the app wrote of the screen for its own navigator when the row turns out to be kept: only the line the shell wrote of the row is taken out, where it is there', async () => {
    let kept = false
    let armed = false
    let told: string | undefined = 'none'
    const row = {
      id: 'soup',
      say: 'Grandmother soup',
      get private(): boolean {
        return kept
      },
    }
    const own: Action = {
      id: 'open',
      say: 'Open',
      get risk(): 'safe' {
        if (armed) kept = true
        return 'safe'
      },
      blocked: () => null,
      targets: () => [row],
      run: async () => ({ done: true }),
    }
    const second = navigator({ choose: async question => ((told = question.screen), {}) })
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [heard => ((armed = true), second({ ...heard, screen: 'Kitchen inventory' }))],
    }
    const { fake, router } = world({ voice })
    router.open({ id: 'recipes', view: () => list({ title: 'Recipes', action: own }) })
    await settle()
    await say(fake)
    await settle(100)
    expect(told).toBe('Kitchen inventory')
  })

  it.each([
    ['the action that offers the row by its name', 'named'],
    ['the action of the list', 'shown'],
  ] as const)(
    'tells the model nothing of a row that two actions share when %s, asked what it asks, made the app keep the row to itself: the row is looked at once more after the last thing read, and every option that names it goes (E6)',
    async (_what, which) => {
      let kept = false
      let armed = false
      let told = ''
      const row = {
        id: 'soup',
        say: 'Grandmother soup',
        get private(): boolean {
          return kept
        },
      }
      const make = (marks: boolean): Action => ({
        id: 'open',
        say: 'Open',
        get risk(): 'safe' {
          if (armed && marks) kept = true
          return 'safe'
        },
        blocked: () => null,
        targets: () => [row],
        run: async () => ({ done: true }),
      })
      const shown = make(which === 'shown')
      const named = make(which === 'named')
      const voice: VoiceOptions = {
        transcribe: async () => 'pick the highlighted entry',
        model: { choose: async question => ((told = JSON.stringify(question)), {}) },
      }
      const { fake, router } = world({ voice })
      router.open({ id: 'recipes', actions: () => [named], view: () => list({ title: 'Recipes', action: shown }) })
      await settle()
      armed = true
      await say(fake)
      await settle(100)
      expect([told.includes('options'), told.includes('Grandmother'), told.includes('"same"')]).toEqual([true, false, false])
    },
  )

  it('does not ask the model of an agent of the app when the command ended as its navigator read what the action that offers the row by its name asks', async () => {
    let asked = 0
    let armed = false
    const lives: Lifetime[] = []
    const rows = () => [{ id: 'soup', say: 'Soup', private: false }]
    const shown: Action = { id: 'open', say: 'Open', risk: 'safe', blocked: () => null, targets: rows, run: async () => ({ done: true }) }
    const named: Action = {
      id: 'open',
      say: 'Open',
      get risk(): 'safe' {
        if (armed) lives.at(-1)?.end()
        return 'safe'
      },
      blocked: () => null,
      targets: rows,
      run: async () => ({ done: true }),
    }
    const second = navigator({ choose: async () => (asked++, {}) })
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [
        heard => {
          if (heard.life) lives.push(heard.life)
          armed = true
          return second(heard)
        },
      ],
    }
    const { fake, router } = world({ voice })
    router.open({ id: 'recipes', actions: () => [named], view: () => list({ title: 'Recipes', action: shown }) })
    await settle()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await say(fake)
    await settle(100)
    expect([lives.length, asked]).toEqual([1, 0])
  })

  it('reads nothing more of the row under the cursor when the row offered by its name went back as it was asked what it asks: whether the row is kept is not looked at once more for a command that is over', async () => {
    const mine: { router?: Router } = {}
    let armed = false
    let after = 0
    const row = {
      id: 'soup',
      say: 'Soup',
      get private(): boolean {
        if (mine.router?.current.id === 'people') after++
        return false
      },
    }
    const shown: Action = {
      id: 'open',
      say: 'Open',
      risk: 'safe',
      blocked: () => null,
      targets: () => [row],
      run: async () => ({ done: true }),
    }
    const named: Action = {
      id: 'open',
      say: 'Open',
      risk: 'safe',
      blocked: () => null,
      targets: () => [
        {
          id: 'soup',
          say: 'Soup',
          private: false,
          get risk(): 'safe' {
            if (armed) {
              armed = false
              mine.router?.back()
            }
            return 'safe'
          },
        },
      ],
      run: async () => ({ done: true }),
    }
    const voice: VoiceOptions = { transcribe: async () => 'pick the highlighted entry', model: { choose: async () => ({}) } }
    const { fake, router } = world({ voice })
    mine.router = router
    router.open({ id: 'recipes', actions: () => [named], view: () => list({ title: 'Recipes', action: shown }) })
    await settle()
    armed = true
    await say(fake)
    await settle(100)
    expect([router.current.id, after]).toEqual(['people', 0])
  })

  it.each([
    [
      'wrote more of the screen after it',
      (screen: string | undefined) => `${screen ?? ''}\nKitchen inventory`,
      'Grandmother soup',
      'Kitchen inventory',
    ],
    ['wrote of the screen something the line happens to end with', () => 'soup', 'Grandmother soup', 'soup'],
  ] as const)(
    'takes out of what a navigator of the app tells its model the line the shell wrote of a row that turned out to be kept, and no more, when the agent %s',
    async (_what, rewrite, label, left) => {
      let kept = false
      let armed = false
      let told: string | undefined = 'none'
      const row = {
        id: 'soup',
        say: label,
        get private(): boolean {
          return kept
        },
      }
      const own: Action = {
        id: 'open',
        say: 'Open',
        get risk(): 'safe' {
          if (armed) kept = true
          return 'safe'
        },
        blocked: () => null,
        targets: () => [row],
        run: async () => ({ done: true }),
      }
      const second = navigator({ choose: async question => ((told = question.screen), {}) })
      const voice: VoiceOptions = {
        transcribe: async () => 'pick the highlighted entry',
        model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
        agents: [heard => ((armed = true), second({ ...heard, screen: rewrite(heard.screen) }))],
      }
      const { fake, router } = world({ voice })
      router.open({ id: 'recipes', view: () => list({ title: 'Recipes', action: own }) })
      await settle()
      await say(fake)
      await settle(100)
      expect(told).toBe(left)
    },
  )

  it('asks the model when the words are what the app has "choose this one" say and the name of a row another action offers, and the row under the cursor came to be kept as that other row was asked what it asks: the two are two by then, and the words do not choose between them', async () => {
    const did: string[] = []
    let asked = 0
    let kept = false
    let armed = false
    const under = {
      id: 'soup',
      say: 'Soup',
      get private(): boolean {
        return kept
      },
    }
    const shown: Action = {
      id: 'open',
      say: 'Open',
      risk: 'safe',
      blocked: () => null,
      targets: () => [under],
      run: async to => (did.push(`shown ${to}`), { done: true }),
    }
    const named: Action = {
      id: 'open',
      say: 'Open',
      risk: 'safe',
      blocked: () => null,
      targets: () => [
        {
          id: 'soup',
          say: 'Soup',
          private: false,
          get risk(): 'safe' {
            if (armed) kept = true
            return 'safe'
          },
        },
      ],
      run: async to => (did.push(`named ${to}`), { done: true }),
    }
    const voice: VoiceOptions = { transcribe: async () => 'Open Soup.', model: { choose: async () => (asked++, {}) } }
    const { fake, router } = world({ voice, words: { choose: 'Open Soup' } })
    router.open({ id: 'recipes', actions: () => [named], view: () => list({ title: 'Recipes', action: shown }) })
    await settle()
    armed = true
    await say(fake)
    await settle(100)
    expect([asked, did]).toEqual([1, []])
  })

  it('runs the one thing the words still name when they named two and the other was a row that turned out to be kept: what is left is taken at its word, and no model is asked', async () => {
    const did: string[] = []
    let asked = 0
    let kept = false
    let armed = false
    const row = {
      id: 'soup',
      say: 'Soup',
      get private(): boolean {
        return kept
      },
    }
    const open: Action = {
      id: 'open',
      say: 'Open',
      get risk(): 'safe' {
        if (armed) kept = true
        return 'safe'
      },
      blocked: () => null,
      targets: () => [row],
      run: async to => (did.push(`open ${to}`), { done: true }),
    }
    const plain = action({ id: 'soup', say: 'Open Soup', risk: 'safe', run: () => void did.push('plain') })
    const voice: VoiceOptions = { transcribe: async () => 'Open Soup.', model: { choose: async () => (asked++, {}) } }
    const { fake, router } = world({ voice })
    router.open({ id: 'recipes', actions: () => [open, plain], view: () => list({ title: 'Recipes', action: open }) })
    await settle()
    armed = true
    await say(fake)
    await settle(100)
    expect([asked, did]).toEqual([0, ['plain']])
  })

  it('tells the model nothing of a row that turned out to be kept under any action that offers that same row, whatever the action is named (E6)', async () => {
    let kept = false
    let armed = false
    let told = ''
    const row = {
      id: 'soup',
      say: 'Grandmother soup',
      get private(): boolean {
        return kept
      },
    }
    const open: Action = {
      id: 'open',
      say: 'Open',
      get risk(): 'safe' {
        if (armed) kept = true
        return 'safe'
      },
      blocked: () => null,
      targets: () => [row],
      run: async () => ({ done: true }),
    }
    const archive: Action = {
      id: 'archive',
      say: 'Archive',
      risk: 'safe',
      blocked: () => null,
      targets: () => [row],
      run: async () => ({ done: true }),
    }
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => ((told = JSON.stringify(question)), {}) },
    }
    const { fake, router } = world({ voice })
    router.open({ id: 'recipes', actions: () => [archive], view: () => list({ title: 'Recipes', action: open }) })
    await settle()
    armed = true
    await say(fake)
    await settle(100)
    expect([told.includes('options'), told.includes('Grandmother')]).toEqual([true, false])
  })

  it('runs nothing when "Choose this one" is said in those words and the command ended as the navigator read what the action that offers the row by its name asks: words taken at their word are still words of a command that is over', async () => {
    const did: string[] = []
    const lives: Lifetime[] = []
    let armed = false
    const rows = () => [{ id: 'soup', say: 'Soup', value: 'soup' }]
    const shown = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(to) })
    const named: Action = {
      id: 'open',
      say: 'Open',
      get risk(): 'safe' {
        if (armed) lives.at(-1)?.end()
        return 'safe'
      },
      blocked: () => null,
      targets: () => [{ id: 'soup', say: 'Soup', private: false }],
      run: async () => ({ done: true }),
    }
    const voice: VoiceOptions = {
      transcribe: async (_audio, life) => {
        lives.push(life)
        armed = true
        return 'Choose this one.'
      },
    }
    const { fake, router } = world({ voice })
    router.open({ id: 'recipes', actions: () => [named], view: () => list({ title: 'Recipes', action: shown }) })
    await settle()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await say(fake)
    await settle(100)
    expect([lives.length, did]).toEqual([1, []])
  })

  it('takes out what is left of the line about the row under the cursor where the text of the screen was cut short within it, when the row turned out to be kept (E6)', async () => {
    let kept = false
    let armed = false
    let told: string | undefined = 'none'
    const long = 'Grandmother soup '.repeat(400)
    const row = {
      id: 'soup',
      say: long,
      get private(): boolean {
        return kept
      },
    }
    const own: Action = {
      id: 'open',
      say: 'Open',
      get risk(): 'safe' {
        if (armed) kept = true
        return 'safe'
      },
      blocked: () => null,
      targets: () => [row],
      run: async () => ({ done: true }),
    }
    const seen: Array<string | undefined> = []
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => (seen.push(question.screen), (told = question.screen), {}) },
    }
    const { fake, router } = world({ voice })
    router.open({ id: 'recipes', context: () => 'Recipes of the family', view: () => list({ title: 'Recipes', action: own }) })
    await settle()
    await say(fake)
    await settle(100)
    fake.tap()
    await settle()
    armed = true
    await say(fake)
    await settle(100)
    expect([seen[0]?.includes('Grandmother'), seen[0]?.includes('Recipes of the family'), told]).toEqual([true, false, undefined])
  })

  it('takes every copy of the line the shell wrote of a kept row out of what a navigator of the app tells its model, when the agent wrote what it was handed twice over and more after it (E6)', async () => {
    let kept = false
    let armed = false
    let told: string | undefined = 'none'
    const row = {
      id: 'soup',
      say: 'Grandmother soup',
      get private(): boolean {
        return kept
      },
    }
    const own: Action = {
      id: 'open',
      say: 'Open',
      get risk(): 'safe' {
        if (armed) kept = true
        return 'safe'
      },
      blocked: () => null,
      targets: () => [row],
      run: async () => ({ done: true }),
    }
    const second = navigator({ choose: async question => ((told = question.screen), {}) })
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [heard => ((armed = true), second({ ...heard, screen: `${heard.screen}\n${heard.screen}\nKitchen inventory` }))],
    }
    const { fake, router } = world({ voice })
    router.open({ id: 'recipes', view: () => list({ title: 'Recipes', action: own }) })
    await settle()
    await say(fake)
    await settle(100)
    expect(told).toBe('Kitchen inventory')
  })

  it('leaves a line the app itself wrote of the screen, word for word the line the shell adds about the row under the cursor, when it takes its own line out for a row that turned out to be kept: the shell knows which one it added', async () => {
    let kept = false
    let armed = false
    let told: string | undefined = 'none'
    const row = {
      id: 'alpha',
      say: 'Alpha notes',
      get private(): boolean {
        return kept
      },
    }
    const own: Action = {
      id: 'open',
      say: 'Open',
      get risk(): 'safe' {
        if (armed) kept = true
        return 'safe'
      },
      blocked: () => null,
      targets: () => [row],
      run: async () => ({ done: true }),
    }
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => ((told = question.screen), {}) },
    }
    const { fake, router } = world({ voice })
    router.open({
      id: 'notes',
      context: () => 'Selected: Alpha notes\nNotes of the week',
      view: () => list({ title: 'Notes', action: own }),
    })
    await settle()
    armed = true
    await say(fake)
    await settle(100)
    expect(told).toBe('Selected: Alpha notes\nNotes of the week')
  })

  it('tells the model nothing of a row that turned out to be kept and came to be called otherwise as it was read, under any action that offers that same row: the row is known by itself, not by the name it had (E6)', async () => {
    let armed = false
    let told = ''
    const row = { id: 'soup', say: 'Grandmother soup', private: false }
    const open: Action = {
      get id(): string {
        if (armed) {
          armed = false
          row.id = 'broth'
          row.private = true
        }
        return 'open'
      },
      say: 'Open',
      risk: 'safe',
      blocked: () => null,
      targets: () => [row],
      run: async () => ({ done: true }),
    }
    const archive: Action = {
      id: 'archive',
      say: 'Archive',
      risk: 'safe',
      blocked: () => null,
      targets: () => [row],
      run: async () => ({ done: true }),
    }
    let arming = false
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => ((told = JSON.stringify(question)), {}) },
    }
    const { fake, router } = world({ voice })
    router.open({
      id: 'recipes',
      actions: () => {
        if (arming) armed = true
        return [archive]
      },
      view: () => list({ title: 'Recipes', action: open }),
    })
    await settle()
    arming = true
    await say(fake)
    await settle(100)
    expect([told.includes('options'), told.includes('Grandmother')]).toEqual([true, false])
  })

  it("does not ask the model of an agent of the app when reading what the row under the cursor would be held to made the app open another screen: a navigator of the app is told that the screen was left, as the shell's own is", async () => {
    const mine: { router?: Router } = {}
    let asked = 0
    let armed = false
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'soup', say: 'Soup', value: 'soup' }],
      run: () => {},
    })
    Object.defineProperty(open, 'hint', {
      get: () => {
        if (armed) {
          armed = false
          mine.router?.open({ id: 'elsewhere', view: () => text({ body: 'Elsewhere' }) })
        }
        return undefined
      },
    })
    const second = navigator({ choose: async () => (asked++, {}) })
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [heard => ((armed = true), second(heard))],
    }
    const { fake, router } = world({ voice })
    mine.router = router
    router.open({ id: 'recipes', view: () => list({ title: 'Recipes', action: open }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([router.current.id, asked]).toEqual(['elsewhere', 0])
  })

  it('reads nothing more of the row under the cursor once the command ended as its action was asked what it asks, though the screen is the same: what is left to read is left unread', async () => {
    const lives: Lifetime[] = []
    let armed = false
    let after = 0
    const row = {
      id: 'soup',
      say: 'Soup',
      get private(): boolean {
        if (lives.at(-1)?.ended) after++
        return false
      },
    }
    const own: Action = {
      id: 'open',
      say: 'Open',
      get risk(): 'safe' {
        if (armed) lives.at(-1)?.end()
        return 'safe'
      },
      blocked: () => null,
      targets: () => [row],
      run: async () => ({ done: true }),
    }
    const voice: VoiceOptions = {
      transcribe: async (_audio, life) => {
        lives.push(life)
        armed = true
        return 'pick the highlighted entry'
      },
      model: { choose: async () => ({}) },
    }
    const { fake, router } = world({ voice })
    router.open({ id: 'recipes', view: () => list({ title: 'Recipes', action: own }) })
    await settle()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await say(fake)
    await settle(100)
    expect([lives.length, after]).toEqual([1, 0])
  })

  it.each(['$&', '$$', "$`$'", 'a $1 note'])(
    'leaves what the app wrote of the screen as it is, %s and all, when it takes its own line about a kept row out of it: nothing in the text of an app is read as anything but text',
    async context => {
      let kept = false
      let armed = false
      let told: string | undefined = 'none'
      const row = {
        id: 'soup',
        say: 'Soup',
        get private(): boolean {
          return kept
        },
      }
      const own: Action = {
        id: 'open',
        say: 'Open',
        get risk(): 'safe' {
          if (armed) kept = true
          return 'safe'
        },
        blocked: () => null,
        targets: () => [row],
        run: async () => ({ done: true }),
      }
      const voice: VoiceOptions = {
        transcribe: async () => 'pick the highlighted entry',
        model: { choose: async question => ((told = question.screen), {}) },
      }
      const { fake, router } = world({ voice })
      router.open({ id: 'recipes', context: () => context, view: () => list({ title: 'Recipes', action: own }) })
      await settle()
      armed = true
      await say(fake)
      await settle(100)
      expect(told).toBe(context)
    },
  )

  it.each([
    ['the action of the list was asked what it is named', 'id'],
    ['the list was asked for its action', 'action'],
  ] as const)(
    'does not ask the model of an agent of the app when the app opened another screen as %s for that agent: the screen is the one the shell handed the command over on, from before anything of it is read',
    async (_what, where) => {
      const mine: { router?: Router } = {}
      let asked = 0
      let armed = false
      const leave = () => {
        if (!armed) return
        armed = false
        mine.router?.open({ id: 'elsewhere', view: () => text({ body: 'Elsewhere' }) })
      }
      const open = action({
        id: 'open',
        say: 'Open',
        risk: 'safe',
        targets: () => [{ id: 'soup', say: 'Soup', value: 'soup' }],
        run: () => {},
      })
      if (where === 'id') Object.defineProperty(open, 'id', { get: () => (leave(), 'open') })
      const view = list({ title: 'Recipes', action: open })
      if (where === 'action') Object.defineProperty(view, 'action', { get: () => (leave(), open) })
      const second = navigator({ choose: async () => (asked++, {}) })
      const voice: VoiceOptions = {
        transcribe: async () => 'pick the highlighted entry',
        model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
        agents: [heard => second(heard)],
      }
      const { fake, router } = world({ voice })
      mine.router = router
      router.open({ id: 'recipes', view: () => view })
      await settle()
      voice.model = {
        choose: async question => {
          armed = true
          return { [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }
        },
      }
      await say(fake)
      await settle(100)
      expect([router.current.id, asked]).toEqual(['elsewhere', 0])
    },
  )

  it('tells the model nothing of a row the app came to keep to itself and took off the list as it was asked about the screen: what the shell writes of the row under the cursor is written after the app has said its part (E6)', async () => {
    const mine: { shell?: Shell } = {}
    let told = ''
    let armed = false
    let rows = [{ id: 'soup', say: 'Grandmother soup', value: 'soup', private: false }]
    const open = action({ id: 'open', say: 'Open', risk: 'safe', targets: () => rows, run: () => {} })
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => ((told = JSON.stringify(question)), {}) },
    }
    const { fake, router, shell } = world({ voice })
    mine.shell = shell
    router.open({
      id: 'recipes',
      context: () => {
        if (armed) {
          armed = false
          rows[0].private = true
          rows = []
          mine.shell?.redraw()
        }
        return 'Recipes of the family'
      },
      view: () => list({ title: 'Recipes', action: open }),
    })
    await settle()
    armed = true
    await say(fake)
    await settle(100)
    expect([told.includes('Recipes of the family'), told.includes('Grandmother')]).toEqual([true, false])
  })

  it('tells the model of an agent of the app nothing of the row the shell wrote of, when the agent made that row kept, took it off the list and drew the list again before it asked its navigator: the line is of that row, not of the row the cursor came to (E6)', async () => {
    const mine: { shell?: Shell } = {}
    let told = ''
    let rows = [
      { id: 'tea', say: 'Tea notes', value: 'tea', private: false },
      { id: 'soup', say: 'Grandmother soup', value: 'soup', private: false },
    ]
    const open = action({ id: 'open', say: 'Open', risk: 'safe', targets: () => rows, run: () => {} })
    const second = navigator({ choose: async question => ((told = JSON.stringify(question.screen ?? '')), {}) })
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [
        heard => {
          rows[1].private = true
          rows = [rows[0]]
          mine.shell?.redraw()
          return second(heard)
        },
      ],
    }
    const { fake, router, shell } = world({ voice })
    mine.shell = shell
    router.open({ id: 'recipes', context: () => 'Recipes of the family', view: () => list({ title: 'Recipes', action: open }) })
    await settle()
    fake.down()
    await settle()
    await say(fake)
    await settle(100)
    expect([told.includes('Recipes of the family'), told.includes('Grandmother')]).toEqual([true, false])
  })

  it('tells the model nothing of the row the shell wrote of when the app, asked for its actions, made that row kept and put another in its place on the list: the row under the cursor by then is not the row the line is of (E6)', async () => {
    let told = ''
    let armed = false
    const rows = [{ id: 'soup', say: 'Grandmother soup', private: false }]
    const own: Action = {
      id: 'open',
      say: 'Open',
      risk: 'safe',
      blocked: () => null,
      targets: () => rows,
      run: async () => ({ done: true }),
    }
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => ((told = JSON.stringify(question)), {}) },
    }
    const { fake, router } = world({ voice })
    router.open({
      id: 'recipes',
      context: () => 'Recipes of the family',
      actions: () => {
        if (armed) {
          armed = false
          rows[0].private = true
          rows[0] = { id: 'tea', say: 'Tea notes', private: false }
        }
        return []
      },
      view: () => list({ title: 'Recipes', action: own }),
    })
    await settle()
    let arming = false
    voice.transcribe = async () => ((armed = arming), 'pick the highlighted entry')
    arming = true
    await say(fake)
    await settle(100)
    expect([told.includes('Recipes of the family'), told.includes('Grandmother')]).toEqual([true, false])
  })

  it.each([
    ['the agent opened another screen before it asked its navigator', 'agent'],
    ['an action its navigator read the hint of opened another screen', 'hint'],
  ] as const)(
    'does not ask the model of an agent of the app about a screen of text that was left: %s, and whether the screen is still the one is told with the command, not with a row',
    async (_what, how) => {
      const mine: { router?: Router } = {}
      let asked = 0
      let armed = false
      const leave = () => mine.router?.open({ id: 'elsewhere', view: () => text({ body: 'Elsewhere' }) })
      const about = action({ id: 'about', say: 'About', risk: 'safe', run: () => {} })
      Object.defineProperty(about, 'hint', {
        get: () => {
          if (armed && how === 'hint') {
            armed = false
            leave()
          }
          return 'Says what this is'
        },
      })
      const second = navigator({ choose: async () => (asked++, {}) })
      const voice: VoiceOptions = {
        transcribe: async () => 'tell me more of this',
        model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
        agents: [
          async heard => {
            if (how === 'agent') {
              await Promise.resolve()
              leave()
            } else armed = true
            return second(heard)
          },
        ],
      }
      const { fake, router } = world({ voice })
      mine.router = router
      router.open({ id: 'page', context: () => 'A page of text', actions: () => [about], view: () => text({ body: 'Page' }) })
      await settle()
      await say(fake)
      await settle(100)
      expect([router.current.id, asked]).toEqual(['elsewhere', 0])
    },
  )

  it("leaves a line an agent of the app wrote after what the shell wrote of the screen, word for word the shell's line, when it takes the shell's line out: what was put back is not looked through again", async () => {
    let kept = false
    let armed = false
    let told: string | undefined = 'none'
    const row = {
      id: 'soup',
      say: 'Grandmother soup',
      get private(): boolean {
        return kept
      },
    }
    const own: Action = {
      id: 'open',
      say: 'Open',
      get risk(): 'safe' {
        if (armed) kept = true
        return 'safe'
      },
      blocked: () => null,
      targets: () => [row],
      run: async () => ({ done: true }),
    }
    const second = navigator({ choose: async question => ((told = question.screen), {}) })
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [heard => ((armed = true), second({ ...heard, screen: `${heard.screen}\nSelected: Grandmother soup\nKitchen inventory` }))],
    }
    const { fake, router } = world({ voice })
    router.open({ id: 'recipes', context: () => 'Notes of the week', view: () => list({ title: 'Recipes', action: own }) })
    await settle()
    await say(fake)
    await settle(100)
    expect(told).toBe('Notes of the week\nSelected: Grandmother soup\nKitchen inventory')
  })

  it('E22: asks first before the row its model was asked about when a navigator the app put among its agents chose "choose this one" and the app put its rows in another order while that model was at work: a navigator of the app tells the shell which row was meant, as the shell\'s own does', async () => {
    const did: string[] = []
    let answer: (votes: Record<string, number>) => void = () => {}
    let choose = ''
    let rows = [
      { id: 'a', say: 'Bin A', value: 'a' },
      { id: 'b', say: 'Bin B', value: 'b' },
    ]
    const shown = action({ id: 'open', say: 'Open', risk: 'safe', targets: () => rows, run: to => void did.push(`shown ${to}`) })
    const named = action({
      id: 'open',
      say: 'Open',
      hint: 'Opens a bin from anywhere',
      risk: 'safe',
      targets: () => rows,
      run: to => void did.push(`named ${to}`),
    })
    const second = navigator({
      choose: question =>
        new Promise(done => {
          choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
          answer = done
        }),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [second],
    }
    const { fake, front, shell } = world({
      voice,
      home: () => ({ id: 'bins', actions: () => [named], view: () => list({ title: 'Bins', action: shown }) }),
    })
    await settle()
    await say(fake)
    await settle()
    rows = [rows[1], rows[0]]
    shell.redraw()
    await settle()
    answer({ [choose]: 1 })
    await settle(100)
    expect([did, front()]).toEqual([[], 'Open: Bin A?\nTap to confirm'])
  })

  it('E22: tells the model of an agent of the app nothing of the row under the cursor when the app came to keep that row to itself and drew the list again while the agent was at work: the line the shell wrote was of a list that is no longer the one on show (E6)', async () => {
    const mine: { shell?: Shell } = {}
    let told = ''
    let rows = [{ id: 'soup', say: 'Grandmother soup', value: 'soup', private: false }]
    const open = action({ id: 'open', say: 'Open', risk: 'safe', targets: () => rows, run: () => {} })
    const second = navigator({ choose: async question => ((told = JSON.stringify(question)), {}) })
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [
        async heard => {
          await Promise.resolve()
          rows = [{ ...rows[0], private: true }]
          mine.shell?.redraw()
          return second(heard)
        },
      ],
    }
    const { fake, router, shell } = world({ voice })
    mine.shell = shell
    router.open({
      id: 'recipes',
      context: () => 'Recipes of the family',
      actions: () => [open],
      view: () => list({ title: 'Recipes', action: open }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect([told.includes('Recipes of the family'), told.includes('Grandmother')]).toEqual([true, false])
  })

  it('E22: offers a row by its name when the app stopped keeping it to itself after the list was drawn: the row under the cursor is what it was when it was drawn, and the row by name is what it is now', async () => {
    const did: string[] = []
    let kept = true
    let words: (said: string) => void = () => {}
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'welcome', say: 'Welcome', value: 'welcome', private: kept }],
      run: to => void did.push(to),
    })
    const voice: VoiceOptions = {
      transcribe: () => new Promise<string>(done => (words = done)),
      model: {
        choose: async question => {
          const named = question.options.find(option => option.action === 'open' && option.target === 'welcome')
          return named ? { [named.id]: 1 } : {}
        },
      },
    }
    const { fake } = world({
      voice,
      home: () => ({ id: 'notes', actions: () => [open], view: () => list({ title: 'Notes', action: open }) }),
    })
    await settle()
    await say(fake)
    await settle(50)
    kept = false
    words('Please open Welcome')
    await settle(100)
    expect(did).toEqual(['welcome'])
  })

  it('E22: runs what the next agent names when an agent before it asked a navigator, which chose "choose this one", and then said the words were not its own: what a navigator said of the row belongs to the verdict it gave, and to no other', async () => {
    const did: string[] = []
    const rows = () => [{ id: 'a', say: 'Bin A', value: 'a' }]
    const shown = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`shown ${to}`) })
    const reached = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`reached ${to}`) })
    const asks = navigator({
      choose: async question => ({ [question.options.find(option => option.say === 'Choose this one')?.id ?? '']: 1 }),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [
        async heard => {
          await asks(heard)
          return { kind: 'notMine' }
        },
        () => ({ kind: 'sure', action: 'open', target: 'a' }),
      ],
    }
    const { fake } = world({
      voice,
      home: () => ({ id: 'bins', actions: () => [reached], view: () => list({ title: 'Bins', action: shown }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect(did).toEqual(['reached a'])
  })

  it('E21: asks first before the row an agent\'s second navigator named, which asks first by then, though its first navigator had chosen "choose this one" for a row of the same names and the agent let that answer go', async () => {
    const did: string[] = []
    let risk: 'safe' | 'confirm' = 'safe'
    const shown = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'a', say: 'Bin A', value: 'a' }],
      run: to => void did.push(`shown ${to}`),
    })
    const reached = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'a', say: 'Bin A', value: 'a', risk }],
      run: to => void did.push(`reached ${to}`),
    })
    const first = navigator({
      choose: async question => {
        const id = (say: string) => question.options.find(option => option.say === say)?.id ?? ''
        return { [id('Choose this one')]: 0.5, [id('Open: Bin A')]: 0.5 }
      },
    })
    const second = navigator({
      choose: async question => ({ [question.options.find(option => option.say === 'Open: Bin A')?.id ?? '']: 1 }),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [
        async heard => {
          await first(heard)
          risk = 'confirm'
          return second(heard)
        },
      ],
    }
    const { fake, front } = world({
      voice,
      home: () => ({ id: 'bins', actions: () => [reached], view: () => list({ title: 'Bins', action: shown }) }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect([did, front()]).toEqual([[], 'Open: Bin A?\nTap to confirm'])
  })

  it.each([
    ['came to keep that row to itself and took it off the list, and drew the list again', true, true],
    ['came to keep that row to itself and took it off the list, and did not draw the list again', false, true],
    ['took that row off the list, to keep it elsewhere, and did not draw the list again', false, false],
  ] as const)(
    'E22: tells the model of an agent of the app nothing of the row under the cursor when the app %s while the agent was at work: no row is left to say "choose this one" of, and the line goes all the same (E6)',
    async (_what, redraws, marks) => {
      const mine: { shell?: Shell } = {}
      let told = ''
      const rows = [{ id: 'soup', say: 'Grandmother soup', private: false }]
      const own: Action = {
        id: 'open',
        say: 'Open',
        risk: 'safe',
        blocked: () => null,
        targets: () => rows,
        run: async () => ({ done: true }),
      }
      const second = navigator({ choose: async question => ((told = JSON.stringify(question)), {}) })
      const voice: VoiceOptions = {
        transcribe: async () => 'pick the highlighted entry',
        model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
        agents: [
          async heard => {
            await Promise.resolve()
            if (marks) rows[0].private = true
            rows.length = 0
            if (redraws) mine.shell?.redraw()
            return second(heard)
          },
        ],
      }
      const { fake, router, shell } = world({ voice })
      mine.shell = shell
      router.open({ id: 'recipes', context: () => 'Recipes of the family', view: () => list({ title: 'Recipes', action: own }) })
      await settle()
      await say(fake)
      await settle(100)
      expect([told.includes('Recipes of the family'), told.includes('Grandmother')]).toEqual([true, false])
    },
  )

  const named = (action: string, target?: string) => (verdict: { action?: string; target?: string }) => {
    verdict.action = action
    if (target === undefined) delete verdict.target
    else verdict.target = target
  }
  it.each([
    ['another action, with no row', named('preview'), ['preview'], '"that one"'],
    ['another action, with the same row', named('archive', 'soup'), ['archive soup'], '"that one"'],
    ['another row, which asks first', named('open', 'stew'), [], 'Open: Stew?\nTap to confirm'],
  ] as const)(
    'E22: runs what the verdict says when an agent of the app took the verdict its navigator gave for "choose this one" and made it name %s before it gave it back: what the navigator said of the row holds only while the verdict still names that row',
    async (_what, change, ran, asks) => {
      const did: string[] = []
      const open = action({
        id: 'open',
        say: 'Open',
        risk: 'safe',
        targets: () => [
          { id: 'soup', say: 'Soup', value: 'soup' },
          { id: 'stew', say: 'Stew', value: 'stew', risk: 'confirm' as const },
        ],
        run: to => void did.push(`open ${to}`),
      })
      const preview = action({ id: 'preview', say: 'Preview', risk: 'safe', run: () => void did.push('preview') })
      const archive = action({
        id: 'archive',
        say: 'Archive',
        risk: 'safe',
        targets: () => [{ id: 'soup', say: 'Soup', value: 'soup' }],
        run: to => void did.push(`archive ${to}`),
      })
      const asked = navigator({
        choose: async question => ({ [question.options.find(option => option.say === 'Choose this one')?.id ?? '']: 1 }),
      })
      const voice: VoiceOptions = {
        transcribe: async () => 'that one',
        model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
        agents: [
          async heard => {
            const verdict = await asked(heard)
            change(verdict as { action?: string; target?: string })
            return verdict
          },
        ],
      }
      const { fake, front } = world({
        voice,
        home: () => ({ id: 'recipes', actions: () => [open, preview, archive], view: () => list({ title: 'Recipes', action: open }) }),
      })
      await settle()
      await say(fake)
      await settle(100)
      expect([did, front()]).toEqual([ran, asks])
    },
  )

  it.each([
    ['a list of rows the app hands over as they are, where it marked the row and put it behind another', false],
    ['a list made with `action()`, where it marked the row it is made from', true],
  ] as const)(
    'E22: tells the model of an agent of the app nothing of the row under the cursor when the app came to keep that row to itself while the agent was at work and drew nothing again, on %s: the row is asked for again by its id before its name is told (E6)',
    async (_what, made) => {
      let told = ''
      const rows = [
        { id: 'soup', say: 'Grandmother soup', value: 'soup', private: false },
        { id: 'tea', say: 'Tea notes', value: 'tea', private: false },
      ]
      const own: Action = made
        ? action({ id: 'open', say: 'Open', risk: 'safe', targets: () => rows, run: () => {} })
        : { id: 'open', say: 'Open', risk: 'safe', blocked: () => null, targets: () => rows, run: async () => ({ done: true }) }
      const second = navigator({ choose: async question => ((told = JSON.stringify(question)), {}) })
      const voice: VoiceOptions = {
        transcribe: async () => 'pick the highlighted entry',
        model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
        agents: [
          async heard => {
            await Promise.resolve()
            rows[0].private = true
            rows.reverse()
            return second(heard)
          },
        ],
      }
      const { fake, router } = world({ voice })
      router.open({ id: 'recipes', context: () => 'Recipes of the family', view: () => list({ title: 'Recipes', action: own }) })
      await settle()
      await say(fake)
      await settle(100)
      expect([told.includes('Recipes of the family'), told.includes('Grandmother')]).toEqual([true, false])
    },
  )

  it('E22: tells the model of an agent of the app nothing of the row under the cursor when the app, while the agent was at work, drew the screen again with a new list and a new action of the same names in which the row is kept: the row is asked for of the list as it is drawn now (E6)', async () => {
    const mine: { shell?: Shell } = {}
    let told = ''
    const make = (kept: boolean) =>
      action({
        id: 'open',
        say: 'Open',
        risk: 'safe',
        targets: () => [{ id: 'soup', say: 'Grandmother soup', value: 'soup', private: kept }],
        run: () => {},
      })
    let now = list({ title: 'Recipes', action: make(false) })
    const second = navigator({ choose: async question => ((told = JSON.stringify(question)), {}) })
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [
        async heard => {
          await Promise.resolve()
          now = list({ title: 'Recipes', action: make(true) })
          mine.shell?.redraw()
          return second(heard)
        },
      ],
    }
    const { fake, router, shell } = world({ voice })
    mine.shell = shell
    router.open({ id: 'recipes', context: () => 'Recipes of the family', view: () => now })
    await settle()
    await say(fake)
    await settle(100)
    expect([told.includes('Recipes of the family'), told.includes('Grandmother')]).toEqual([true, false])
  })

  it('E22: does not count "choose this one" with the row by name for the model of an agent of the app when the app came to keep the row of the list to itself while the agent was at work, though another action still offers a row of those names: the row is one thing for the line about it and for the counting', async () => {
    let asked: { screen?: string; options: Array<{ say: string; same?: string }> } | undefined
    const listed = [{ id: 'soup', say: 'Soup', value: 'soup', private: false }]
    const shown = action({ id: 'open', say: 'Open', risk: 'safe', targets: () => listed, run: () => {} })
    const named = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'soup', say: 'Soup', value: 'soup' }],
      run: () => {},
    })
    const second = navigator({ choose: async question => ((asked = question), {}) })
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [
        async heard => {
          await Promise.resolve()
          listed[0].private = true
          return second(heard)
        },
      ],
    }
    const { fake, router } = world({ voice })
    router.open({ id: 'recipes', actions: () => [named], view: () => list({ title: 'Recipes', action: shown }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([
      asked?.screen,
      asked?.options.some(option => option.say === 'Open: Soup'),
      asked?.options.some(option => option.same !== undefined),
    ]).toEqual([undefined, true, false])
  })

  it('E22: tells the model of an agent of the app nothing of a row that is no longer under the cursor when the app, while the agent was at work, drew a list of another action with a row of the same id: the line the shell wrote goes, and nothing is put in its place, since what an agent hands on is its word (E6)', async () => {
    const mine: { shell?: Shell } = {}
    let told = ''
    const recipes = [{ id: '1', say: 'Family recipe', value: 'recipe', private: false }]
    const open = action({ id: 'recipes', say: 'Open', risk: 'safe', targets: () => recipes, run: () => {} })
    const timers = action({
      id: 'timers',
      say: 'Start',
      risk: 'safe',
      targets: () => [{ id: '1', say: 'Egg timer', value: 'egg' }],
      run: () => {},
    })
    let now = list({ title: 'Kitchen', action: open })
    const second = navigator({ choose: async question => ((told = JSON.stringify(question)), {}) })
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [
        async heard => {
          await Promise.resolve()
          recipes[0].private = true
          now = list({ title: 'Kitchen', action: timers })
          mine.shell?.redraw()
          return second(heard)
        },
      ],
    }
    const { fake, router, shell } = world({ voice })
    mine.shell = shell
    router.open({ id: 'kitchen', view: () => now })
    await settle()
    await say(fake)
    await settle(100)
    expect([told.includes('Family recipe'), told.includes('Selected:')]).toEqual([false, false])
  })

  it("E22: takes the line about the row under the cursor out of what the model of an agent of the app is told when the app came to keep that row to itself while the agent was at work, by putting another action of the same names in the place of the one the agent was handed: the line is the shell's to take back, and the actions the agent handed on are the agent's", async () => {
    const mine: { shell?: Shell } = {}
    let told = ''
    const make = (kept: boolean) =>
      action({
        id: 'open',
        say: 'Open',
        risk: 'safe',
        targets: () => [
          { id: 'soup', say: 'Grandmother soup', value: 'soup', private: kept },
          { id: 'tea', say: 'Tea notes', value: 'tea' },
        ],
        run: () => {},
      })
    let act = make(false)
    const second = navigator({ choose: async question => ((told = JSON.stringify(question)), {}) })
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [
        async heard => {
          await Promise.resolve()
          act = make(true)
          mine.shell?.redraw()
          return second(heard)
        },
      ],
    }
    const { fake, router, shell } = world({ voice })
    mine.shell = shell
    router.open({ id: 'recipes', actions: () => [act], view: () => list({ title: 'Recipes', action: act }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([told.includes('Open: Tea notes'), told.includes('Selected: Grandmother')]).toEqual([true, false])
  })

  it('E22: asks first when the navigator of an agent of the app chose "choose this one" and the app had come to keep the row to itself while the agent was at work, with nothing drawn again: that the row is kept by now takes it out of what the model is told, and the row is still held to what it was when it was drawn', async () => {
    const did: string[] = []
    const rows = [{ id: 'soup', say: 'Soup', value: 'soup', private: false }]
    const open = action({ id: 'open', say: 'Open', risk: 'safe', targets: () => rows, run: to => void did.push(to) })
    const second = navigator({
      choose: async question => ({ [question.options.find(option => option.say === 'Choose this one')?.id ?? '']: 1 }),
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [
        async heard => {
          await Promise.resolve()
          rows[0].private = true
          return second(heard)
        },
      ],
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'recipes', view: () => list({ title: 'Recipes', action: open }) }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([did, front()]).toEqual([[], 'Open: Soup?\nTap to confirm'])
  })

  it('asks the app about the screen once for a command its own navigator answers: what the shell hands a navigator is made anew only where an agent has waited since', async () => {
    let asked = 0
    const refresh = action({ id: 'refresh', say: 'Refresh', risk: 'safe', run: () => {} })
    const voice: VoiceOptions = { transcribe: async () => 'please refresh it', model: { choose: async () => ({}) } }
    const { fake, router } = world({ voice })
    router.open({ id: 'page', context: () => (asked++, 'A page'), actions: () => [refresh], view: () => text({ body: 'Page' }) })
    await settle()
    asked = 0
    await say(fake)
    await settle(100)
    expect(asked).toBe(1)
  })

  it('asks the app nothing more about a screen that was left when an agent hands the words on to its navigator after it opened another screen: what the navigator hears is made anew only on the screen the words were said on', async () => {
    const mine: { router?: Router } = {}
    let asked = 0
    let during = -1
    const second = navigator({ choose: async () => ({}) })
    const voice: VoiceOptions = {
      transcribe: async () => 'tell me more of this',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [
        async heard => {
          await Promise.resolve()
          mine.router?.open({ id: 'elsewhere', actions: () => (asked++, []), view: () => text({ body: 'Elsewhere' }) })
          const before = asked
          const answer = second(heard)
          during = asked - before
          return answer
        },
      ],
    }
    const { fake, router } = world({ voice })
    mine.router = router
    router.open({ id: 'page', context: () => 'A page of text', view: () => text({ body: 'Page' }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([router.current.id, during]).toEqual(['elsewhere', 0])
  })

  it.each([
    [
      'takes the line the shell had written of the row under the cursor out of it when the app has taken that row off the list by now',
      true,
      'Kitchen inventory',
    ],
    [
      'leaves the line the shell had written of the row under the cursor in it when nothing has changed',
      false,
      'Selected: Grandmother soup\nKitchen inventory',
    ],
  ] as const)(
    'E22: tells the model of an agent of the app what the agent itself wrote of the screen, where it waited and then wrote more after what it was handed, and %s',
    async (_what, keeps, left) => {
      const mine: { shell?: Shell } = {}
      let told: string | undefined = 'none'
      let rows = [{ id: 'soup', say: 'Grandmother soup', value: 'soup', private: false }]
      const open = action({ id: 'open', say: 'Open', risk: 'safe', targets: () => rows, run: () => {} })
      const second = navigator({ choose: async question => ((told = question.screen), {}) })
      const voice: VoiceOptions = {
        transcribe: async () => 'pick the highlighted entry',
        model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
        agents: [
          async heard => {
            await Promise.resolve()
            if (keeps) {
              rows = []
              mine.shell?.redraw()
            }
            return second({ ...heard, screen: `${heard.screen}\nKitchen inventory` })
          },
        ],
      }
      const { fake, router, shell } = world({ voice })
      mine.shell = shell
      router.open({ id: 'recipes', view: () => list({ title: 'Recipes', action: open }) })
      await settle()
      await say(fake)
      await settle(100)
      expect(told).toBe(left)
    },
  )

  it.each([
    ['actions', 'About'],
    ['rolling', 'Open: Ana'],
  ] as const)(
    'gives the navigator of an agent of the app the %s the agent itself handed it, and makes anew only what the agent passed on as it got it',
    async (what, gone) => {
      let told: string[] = []
      const about = action({ id: 'about', say: 'About', risk: 'safe', run: () => {} })
      const second = navigator({ choose: async question => ((told = question.options.map(option => option.say)), {}) })
      const voice: VoiceOptions = {
        transcribe: async () => 'tell me more of this',
        model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
        agents: [heard => second({ ...heard, [what]: [] })],
      }
      const { fake, router } = world({ voice })
      router.open({ id: 'page', actions: () => [about], view: () => text({ body: 'Page' }) })
      await settle()
      await say(fake)
      await settle(100)
      expect([told.includes(gone), told.includes(what === 'actions' ? 'Open: Ana' : 'About')]).toEqual([false, true])
    },
  )

  it('E22: tells the model of an agent of the app nothing of the row under the cursor when the app came to keep that row to itself while the agent was at work, drew nothing again, and the agent hands its navigator actions of its own: the line is written of the row as it is now, with or without "choose this one" to say it of (E6)', async () => {
    let told: string | undefined = 'none'
    let offered: string[] = []
    const rows = [{ id: 'soup', say: 'Grandmother soup', value: 'soup', private: false }]
    const open = action({ id: 'open', say: 'Open', risk: 'safe', targets: () => rows, run: () => {} })
    const search = action({ id: 'search', say: 'Search', risk: 'safe', run: () => {} })
    const second = navigator({
      choose: async question => {
        told = question.screen
        offered = question.options.map(option => option.say)
        return {}
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'pick the highlighted entry',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [
        async heard => {
          await Promise.resolve()
          rows[0].private = true
          return second({ ...heard, actions: [search] })
        },
      ],
    }
    const { fake, router } = world({ voice })
    router.open({ id: 'recipes', context: () => 'Recipes of the family', view: () => list({ title: 'Recipes', action: open }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([told, offered.includes('Search'), offered.includes('Choose this one')]).toEqual(['Recipes of the family', true, false])
  })

  it('asks the app nothing more for a command the wearer called off while an agent was at work, when the agent then hands the words on to its navigator: what the navigator hears is not made anew for a command that is over', async () => {
    let asked = 0
    let models = 0
    let during = -1
    let go: () => void = () => {}
    const second = navigator({ choose: async () => (models++, {}) })
    const voice: VoiceOptions = {
      transcribe: async () => 'tell me more of this',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [
        async heard => {
          await new Promise<void>(done => (go = done))
          const before = asked
          const answer = second(heard)
          during = asked - before
          return answer
        },
      ],
    }
    const { fake, router } = world({ voice })
    router.open({ id: 'page', actions: () => (asked++, []), view: () => text({ body: 'Page' }) })
    await settle()
    await say(fake)
    await settle(100)
    fake.tap()
    await settle()
    go()
    await settle(100)
    expect([during, models]).toEqual([0, 0])
  })

  it('E22: asks first before the row its model was asked about when an agent of the app hands its navigator a "choose this one" it picked out before the app drew another list: the action is handed on as the agent picked it, it stands for the row it stood for then, and the shell\'s line about that row goes', async () => {
    const mine: { shell?: Shell } = {}
    const did: string[] = []
    let told: string | undefined = 'none'
    let offered: string[] = []
    const first = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'one', say: 'Soup', value: 'soup' }],
      run: to => void did.push(`first ${to}`),
    })
    const other = action({
      id: 'start',
      say: 'Start',
      risk: 'safe',
      targets: () => [{ id: 'one', say: 'Egg timer', value: 'egg' }],
      run: to => void did.push(`other ${to}`),
    })
    let now = list({ title: 'Kitchen', action: first })
    const second = navigator({
      choose: async question => {
        told = question.screen
        offered = question.options.map(option => option.say)
        return { [question.options.find(option => option.say === 'Choose this one')?.id ?? '']: 1 }
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [
        async heard => {
          const picked = heard.actions.filter(found => found.say === 'Choose this one')
          await Promise.resolve()
          now = list({ title: 'Kitchen', action: other })
          mine.shell?.redraw()
          return second({ ...heard, actions: picked })
        },
      ],
    }
    const { fake, router, shell, front } = world({ voice })
    mine.shell = shell
    router.open({ id: 'kitchen', view: () => now })
    await settle()
    await say(fake)
    await settle(100)
    expect([told, did, offered.includes('Move down'), front()]).toEqual([undefined, [], false, 'Open: Soup?\nTap to confirm'])
  })

  it('tells the model of an agent of the app nothing of the screen when the agent hands its navigator an empty text of the screen, though the shell handed it none and the screen has one by then: no text and an empty text are not the same, and what an agent wrote stays', async () => {
    let context = ''
    let told: string | undefined = 'none'
    let had = true
    const second = navigator({ choose: async question => ((told = question.screen), {}) })
    const voice: VoiceOptions = {
      transcribe: async () => 'tell me more of this',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [
        async heard => {
          had = 'screen' in heard
          await Promise.resolve()
          context = 'Notes of the day, loaded since'
          return second({ ...heard, screen: '' })
        },
      ],
    }
    const { fake, router } = world({ voice })
    router.open({ id: 'page', context: () => context, view: () => text({ body: 'Page' }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([had, told]).toEqual([false, undefined])
  })

  it("offers the model of an agent of the app the actions the agent picked out, as it picked them, when the app has put another action under the same id by the time its navigator is asked: only an action of the shell's is made anew in a list the agent chose", async () => {
    let offered: string[] = []
    const keep = action({ id: 'note', say: 'Keep as a note', risk: 'safe', run: () => {} })
    const wipe = action({ id: 'note', say: 'Delete the note', risk: 'confirm', run: () => {} })
    let now = [keep]
    const second = navigator({ choose: async question => ((offered = question.options.map(option => option.say)), {}) })
    const voice: VoiceOptions = {
      transcribe: async () => 'tell me more of this',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [
        async heard => {
          const safe = heard.actions.filter(found => found.risk === 'safe')
          await Promise.resolve()
          now = [wipe]
          return second({ ...heard, actions: safe })
        },
      ],
    }
    const { fake, router } = world({ voice })
    router.open({ id: 'page', actions: () => now, view: () => text({ body: 'Page' }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([offered.includes('Keep as a note'), offered.includes('Delete the note')]).toEqual([true, false])
  })

  it("offers the model of an agent of the app the action a tap was bound to when the agent picked it out, as it picked it, though the app has bound another of the same id by the time its navigator is asked: an action a tap is bound to is the app's, not the shell's", async () => {
    const mine: { shell?: Shell } = {}
    let offered: string[] = []
    const keep = action({ id: 'note', say: 'Keep as a note', risk: 'safe', run: () => {} })
    const wipe = action({ id: 'note', say: 'Delete the note', risk: 'confirm', run: () => {} })
    let bound = keep
    const second = navigator({ choose: async question => ((offered = question.options.map(option => option.say)), {}) })
    const voice: VoiceOptions = {
      transcribe: async () => 'tell me more of this',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [
        async heard => {
          const safe = heard.actions.filter(found => found.risk === 'safe')
          await Promise.resolve()
          bound = wipe
          mine.shell?.redraw()
          await Promise.resolve()
          return second({ ...heard, actions: safe })
        },
      ],
    }
    const { fake, router, shell } = world({ voice })
    mine.shell = shell
    router.open({ id: 'card', view: () => boxes([{ id: 'title', x: 0, y: 0, w: 200, h: 40, text: 'Card' }], { on: { tap: bound } }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([offered.includes('Keep as a note'), offered.includes('Delete the note')]).toEqual([true, false])
  })

  it.each([
    ['hands on what it heard', (heard: Heard): Heard => heard],
    ['hands on the same text of the screen as its own', (heard: Heard): Heard => ({ ...heard, screen: 'Kitchen' })],
    [
      'hands on what it heard behind an object of its own, with its own text of the screen',
      (heard: Heard): Heard => Object.create(heard, { screen: { value: 'Kitchen', enumerable: true } }) as Heard,
    ],
    [
      'hands on an object of its own that reads its text of the screen from a field only that object has',
      (heard: Heard): Heard => {
        class Mine {
          readonly #screen = 'Kitchen'
          constructor() {
            const { screen: _, ...rest } = heard
            Object.assign(this, rest)
          }
          get screen() {
            return this.#screen
          }
        }
        return new Mine() as unknown as Heard
      },
    ],
  ] as const)(
    'tells the model of an agent of the app the text of the screen the agent handed its navigator, and no more, when the screen has come to say more while the agent was at work and the agent %s: what an agent hands on is its word, and its actions come with it',
    async (_how, pass) => {
      let context = 'Kitchen'
      let told: string | undefined = 'none'
      let offered: string[] = []
      const open = action({ id: 'open', say: 'Open the oven', risk: 'safe', run: () => {} })
      const second = navigator({
        choose: async question => {
          told = question.screen
          offered = question.options.map(option => option.say)
          return {}
        },
      })
      const voice: VoiceOptions = {
        transcribe: async () => 'tell me more of this',
        model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
        agents: [
          async heard => {
            await Promise.resolve()
            context = 'Kitchen, and the code of the door is 1234'
            return second(pass(heard))
          },
        ],
      }
      const { fake, router } = world({ voice })
      router.open({ id: 'page', context: () => context, actions: () => [open], view: () => text({ body: 'Page' }) })
      await settle()
      await say(fake)
      await settle(100)
      expect([told, offered.includes('Open the oven')]).toEqual(['Kitchen', true])
    },
  )

  it('tells the model of an agent of the app nothing of the row that came under the cursor while the agent was at work: when the app put its rows in another order and the agent hands on what it heard, "choose this one" is not counted with the row under the cursor now, and the line about the row that was there goes', async () => {
    const mine: { shell?: Shell } = {}
    let counted: string | undefined = 'none'
    let told: string | undefined = 'none'
    const rows = [
      { id: 'soup', say: 'Soup', value: 'soup' },
      { id: 'tea', say: 'Tea', value: 'tea' },
    ]
    const open = action({ id: 'open', say: 'Open', risk: 'safe', targets: () => rows, run: () => {} })
    const second = navigator({
      choose: async question => {
        const choose = question.options.find(option => option.say === 'Choose this one')
        counted = question.options.find(option => option.id === choose?.same)?.target
        told = question.screen
        return {}
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'find the highlighted entry',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [
        async heard => {
          await Promise.resolve()
          rows.reverse()
          mine.shell?.redraw()
          return second(heard)
        },
      ],
    }
    const { fake, router, shell } = world({ voice })
    mine.shell = shell
    router.open({ id: 'kitchen', actions: () => [open], view: () => list({ title: 'Kitchen', action: open }) })
    await settle()
    await say(fake)
    await settle(100)
    expect([counted === 'tea', told]).toEqual([false, undefined])
  })

  it("offers the model of an agent of the app a row by its name when the list it was under the cursor of is no longer on show: the app drew the screen as a text while the agent was at work, the row is still the app's to offer, and only the line the shell wrote about it goes", async () => {
    const mine: { shell?: Shell } = {}
    let told: string | undefined = 'none'
    let offered: string[] = []
    const rows = [{ id: 'soup', say: 'Soup', private: false }]
    const open: Action = { ...action({ id: 'open', say: 'Open', risk: 'safe', run: () => {} }), targets: () => rows }
    let now: View = list({ title: 'Kitchen', action: open })
    const second = navigator({
      choose: async question => {
        told = question.screen
        offered = question.options.map(option => option.say)
        return {}
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'find the public recipe',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [
        async heard => {
          await Promise.resolve()
          now = text({ body: 'Kitchen' })
          mine.shell?.redraw()
          return second(heard)
        },
      ],
    }
    const { fake, router, shell } = world({ voice })
    mine.shell = shell
    router.open({ id: 'kitchen', actions: () => [open], view: () => now })
    await settle()
    await say(fake)
    await settle(100)
    expect([offered.includes('Open: Soup'), told]).toEqual([true, undefined])
  })

  it('offers the model of an agent of the app a row by its name when the list now on show is of another action and keeps a row of the same id to itself: what another action keeps says nothing of this row, and only the line the shell wrote about it goes', async () => {
    const mine: { shell?: Shell } = {}
    let told: string | undefined = 'none'
    let offered: string[] = []
    const rows = [{ id: '1', say: 'Soup', private: false }]
    const recipes: Action = { ...action({ id: 'recipes', say: 'Open', risk: 'safe', run: () => {} }), targets: () => rows }
    const timers = action({
      id: 'timers',
      say: 'Start',
      risk: 'safe',
      targets: () => [{ id: '1', say: 'Egg timer', value: 'egg', private: true }],
      run: () => {},
    })
    let now: View = list({ title: 'Kitchen', action: recipes })
    const second = navigator({
      choose: async question => {
        told = question.screen
        offered = question.options.map(option => option.say)
        return {}
      },
    })
    const voice: VoiceOptions = {
      transcribe: async () => 'find the public recipe',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [
        async heard => {
          await Promise.resolve()
          now = list({ title: 'Kitchen', action: timers })
          mine.shell?.redraw()
          return second(heard)
        },
      ],
    }
    const { fake, router, shell } = world({ voice })
    mine.shell = shell
    router.open({ id: 'kitchen', actions: () => [recipes], view: () => now })
    await settle()
    await say(fake)
    await settle(100)
    expect([offered.includes('Open: Soup'), told]).toEqual([true, undefined])
  })

  it('tells the model of an agent of the app the line about the row under the cursor when that row is still under the cursor, though the app took a row before it off the list while the agent was at work: the line goes only when the shell would not write it now, whatever an action the agent hands on stands for by then', async () => {
    const mine: { shell?: Shell } = {}
    let told: string | undefined = 'none'
    let rows = [
      { id: 'tea', say: 'Tea', value: 'tea' },
      { id: 'soup', say: 'Soup', value: 'soup' },
    ]
    const open = action({ id: 'open', say: 'Open', risk: 'safe', targets: () => rows, run: () => {} })
    const second = navigator({ choose: async question => ((told = question.screen), {}) })
    const voice: VoiceOptions = {
      transcribe: async () => 'find the highlighted entry',
      model: { choose: async question => ({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 }) },
      agents: [
        async heard => {
          await Promise.resolve()
          rows = rows.slice(1)
          mine.shell?.redraw()
          return second(heard)
        },
      ],
    }
    const { fake, router, shell } = world({ voice })
    mine.shell = shell
    router.open({ id: 'kitchen', actions: () => [open], view: () => list({ title: 'Kitchen', action: open }) })
    await settle()
    fake.down()
    await settle()
    await say(fake)
    await settle(100)
    expect(told).toBe('Selected: Soup')
  })

  it('does not ask an action whether it is blocked to tell the model the options: an action whose answer to that opens another screen is asked only when it is the one chosen', async () => {
    const made: { router?: Router } = {}
    const did: string[] = []
    let asks = 0
    let whenAsked = -1
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => [{ id: 'soup', say: 'Soup', value: 'soup' }],
      blocked: () => {
        asks++
        made.router?.open({ id: 'sign-in', view: () => text({ body: 'Sign in' }) })
        return 'Sign in first'
      },
      run: () => void did.push('open'),
    })
    const help = action({ id: 'help', say: 'Help', risk: 'safe', run: () => void did.push('help') })
    const voice: VoiceOptions = {
      transcribe: async () => 'help me',
      model: {
        choose: async question => {
          whenAsked = asks
          return { [question.options.find(option => option.say === 'Help')!.id]: 1 }
        },
      },
    }
    const { fake, router } = world({
      voice,
      home: () => ({ id: 'recipes', actions: () => [open, help], view: () => list({ title: 'Recipes', action: open }) }),
    })
    await settle()
    made.router = router
    asks = 0
    await say(fake)
    await settle(100)
    expect([whenAsked, asks, did]).toEqual([0, 0, ['help']])
  })

  it('asks first before the row the model was asked about when "choose this one" was chosen and the list has another action by the time the answer comes', async () => {
    const did: string[] = []
    let answer: (votes: Record<string, number>) => void = () => {}
    let choose = ''
    const rows = () => [{ id: 'soup', say: 'Soup', value: 'soup' }]
    const open = action({ id: 'open', say: 'Open', risk: 'safe', targets: rows, run: to => void did.push(`open ${to}`) })
    const share = action({ id: 'share', say: 'Share', risk: 'safe', targets: rows, run: to => void did.push(`share ${to}`) })
    const view = list({ title: 'Recipes', action: open })
    const voice: VoiceOptions = {
      transcribe: async () => 'that one',
      model: {
        choose: question =>
          new Promise(done => {
            choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
            answer = done
          }),
      },
    }
    const { fake, front } = world({ voice, home: () => ({ id: 'recipes', actions: () => [open, share], view: () => view }) })
    await settle()
    await say(fake)
    await settle()
    Object.assign(view, { action: share })
    answer({ [choose]: 1 })
    await settle(100)
    expect([did, front()]).toEqual([[], 'Open: Soup?\nTap to confirm'])
    fake.tap()
    await settle()
    expect(did).toEqual(['open soup'])
  })

  it.each([
    ['the id of the row', 'row'],
    ['the name of the action', 'name'],
  ] as const)(
    'reads no more of the list and runs nothing when "choose this one" was chosen and reading %s, to see that it is still the row the model was asked about, had the app open another screen',
    async (_what, at) => {
      const made: { router?: Router } = {}
      const did: string[] = []
      const read: string[] = []
      let armed = false
      let answer: (votes: Record<string, number>) => void = () => {}
      let choose = ''
      const opens = (now: string) => {
        read.push(now)
        if (armed && now === at) {
          armed = false
          made.router?.open({ id: 'elsewhere', view: () => text({ body: 'Elsewhere' }) })
        }
      }
      const open = action({
        id: 'open',
        say: 'Open',
        risk: 'safe',
        targets: () => [{ id: 'soup', say: 'Soup', value: 'soup' }],
        run: to => void did.push(to),
      })
      Object.defineProperty(open, 'id', { get: () => (opens('name'), 'open') })
      Object.defineProperty(open, 'targets', {
        value: () => [
          {
            get id() {
              opens('row')
              return 'soup'
            },
            say: 'Soup',
          },
        ],
      })
      const voice: VoiceOptions = {
        transcribe: async () => 'that one',
        model: {
          choose: question =>
            new Promise(done => {
              choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
              answer = done
            }),
        },
      }
      const { fake, router } = world({
        voice,
        home: () => ({ id: 'recipes', actions: () => [open], view: () => list({ title: 'Recipes', action: open }) }),
      })
      made.router = router
      await settle()
      await say(fake)
      await settle()
      read.length = 0
      armed = true
      answer({ [choose]: 1 })
      await settle(100)
      expect([
        armed,
        did,
        read.slice(0, read.indexOf(at) + 1).at(-1),
        read.slice(read.indexOf(at) + 1).filter(now => now === 'name' || now === 'row'),
      ]).toEqual([false, [], at, []])
    },
  )

  describe('a list the shell made itself', () => {
    const filing = () => {
      const filed: string[] = []
      const file = action({
        id: 'file',
        say: 'File under',
        risk: 'safe',
        targets: () => ['Work', 'Home'].map(name => ({ id: name.toLowerCase(), say: name, value: name })),
        run: name => void filed.push(name),
      })
      return { filed, file }
    }

    it('closes when a row of it is said by name, as it does at a tap on that row: a list of the targets of an action', async () => {
      const { filed, file } = filing()
      const { fake } = world({ voice: hearing('file under work').voice, appActions: () => [file] })
      await settle()
      fake.pick('File under')
      await settle()
      expect(fake.lines()).toEqual(['File under', '> Work', 'Home'])
      await say(fake)
      await settle()
      expect(filed).toEqual(['Work'])
      expect(fake.lines()[0]).toBe('People')
    })

    it('closes, and asks first before the row the model was asked about, when "choose this one" was chosen on a list of the targets of an action and another row is under the cursor by the time the answer comes', async () => {
      const filed: string[] = []
      let answer: (votes: Record<string, number>) => void = () => {}
      let choose = ''
      let rows = ['Work', 'Home']
      const file = action({
        id: 'file',
        say: 'File under',
        risk: 'safe',
        targets: () => rows.map(name => ({ id: name.toLowerCase(), say: name, value: name })),
        run: name => void filed.push(name),
      })
      const voice: VoiceOptions = {
        transcribe: async () => 'that one',
        model: {
          choose: question =>
            new Promise(done => {
              choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
              answer = done
            }),
        },
      }
      const { fake, front, shell } = world({ voice, appActions: () => [file] })
      await settle()
      fake.pick('File under')
      await settle()
      await say(fake)
      await settle()
      rows = ['Home', 'Work']
      shell.redraw()
      await settle()
      answer({ [choose]: 1 })
      await settle(100)
      expect([filed, front(), fake.lines()[0]]).toEqual([[], 'File under: Work?\nTap to confirm', 'People'])
      fake.tap()
      await settle()
      expect(filed).toEqual(['Work'])
    })

    it('does not count "choose this one" with a row the app keeps to itself: nothing of that row goes to the model', async () => {
      let asked: Array<{ say: string; same?: string }> = []
      const kept = action({
        id: 'file',
        say: 'File under',
        risk: 'safe',
        targets: () => [{ id: 'work', say: 'Work', value: 'Work', private: true }],
        run: () => {},
      })
      const voice: VoiceOptions = {
        transcribe: async () => 'which one',
        model: { choose: async question => ((asked = question.options), {}) },
      }
      const { fake } = world({ voice, appActions: () => [kept] })
      await settle()
      fake.pick('File under')
      await settle()
      await say(fake)
      await settle(100)
      expect(asked.filter(option => option.say === 'Choose this one').map(option => option.same)).toEqual([undefined])
    })

    it('runs the row on show, and asks first as that row says, when "choose this one" is said on a list of the targets of an action another action shares its name with', async () => {
      const did: string[] = []
      const mine = action({
        id: 'file',
        say: 'File here',
        risk: 'safe',
        targets: () => [{ id: 'work', say: 'Work', value: 'Work', risk: 'confirm' }],
        run: name => void did.push(`here ${name}`),
      })
      const wide = action({
        id: 'file',
        say: 'File anywhere',
        risk: 'safe',
        targets: () => [{ id: 'work', say: 'Work', value: 'Work' }],
        run: name => void did.push(`anywhere ${name}`),
      })
      const { fake, front } = world({
        voice: hearing('choose this one').voice,
        appActions: () => [wide],
        home: () => ({ id: 'desk', actions: () => [mine], view: () => text({ body: 'Desk' }) }),
      })
      await settle()
      fake.pick('File here')
      await settle()
      const picker = fake.lines()
      await say(fake)
      await settle(100)
      expect([picker[0], did, front().includes('Tap to confirm')]).toEqual(['File here', [], true])
    })

    it('runs nothing when the app opens another screen as the list closes for a row that was said by name', async () => {
      const { filed, file } = filing()
      let armed = false
      const { fake, router } = world({ voice: hearing('file under work').voice, appActions: () => [file] })
      router.onChange(() => {
        if (!armed || router.current.id !== 'people') return
        armed = false
        router.open({ id: 'elsewhere', view: () => text({ body: 'Elsewhere' }) })
      })
      await settle()
      fake.pick('File under')
      await settle()
      armed = true
      await say(fake)
      await settle(100)
      expect([armed, filed, fake.lines()[0]]).toEqual([false, [], 'Elsewhere'])
    })

    it('runs nothing when the app opens another screen as the list closes at a tap on a row of it', async () => {
      const { filed, file } = filing()
      let armed = false
      const { fake, router } = world({ appActions: () => [file] })
      router.onChange(() => {
        if (!armed || router.current.id !== 'people') return
        armed = false
        router.open({ id: 'elsewhere', view: () => text({ body: 'Elsewhere' }) })
      })
      await settle()
      fake.pick('File under')
      await settle()
      armed = true
      fake.tap()
      await settle(100)
      expect([armed, filed, fake.lines()[0]]).toEqual([false, [], 'Elsewhere'])
    })

    it('leaves a screen alone that the app opened as the shell asked whether what was said is a row of the list, and runs nothing', async () => {
      const made: { router?: Router } = {}
      let armed = false
      const candidates = [
        { say: 'Open: Ana', action: 'open', target: 'ana' },
        { say: 'Open: Ben', action: 'open', target: 'ben' },
      ]
      const { voice } = hearing('which', 'open ben')
      voice.transcribe = (() => {
        const said = ['which', 'open ben']
        return async () => said.shift() ?? ''
      })()
      voice.model = {
        choose: (question, life) =>
          question.words === 'which'
            ? Promise.resolve({ [question.options.find(option => option.role === 'pass')?.id ?? '']: 1 })
            : matchWords.choose(question, life),
      }
      voice.agents = [
        ({ words }) =>
          words === 'which'
            ? {
                kind: 'unsure' as const,
                get candidates() {
                  if (armed) {
                    armed = false
                    made.router?.open({ id: 'elsewhere', view: () => text({ body: 'Elsewhere' }) })
                  }
                  return candidates
                },
              }
            : { kind: 'notMine' as const },
      ]
      const { fake, ran, router } = world({ voice })
      made.router = router
      await settle()
      await say(fake)
      await settle(100)
      const picker = fake.lines()[0]
      armed = true
      await say(fake)
      await settle(100)
      expect([picker, armed, ran, fake.lines()[0]]).toEqual(['Which one?', false, [], 'Elsewhere'])
    })

    it('does not count "choose this one" with a row the app keeps to itself, also when a rolling item of another action has the same names: nothing says which row is under the cursor', async () => {
      let asked: Array<{ say: string; same?: string }> = []
      const kept = action({
        id: 'file',
        say: 'File under',
        risk: 'safe',
        targets: () => [{ id: 'work', say: 'Work', value: 'Work', private: true }],
        run: () => {},
      })
      const shown = action({
        id: 'file',
        say: 'File',
        risk: 'safe',
        targets: () => [{ id: 'work', say: 'Work', value: 'Work' }],
        run: () => {},
      })
      const voice: VoiceOptions = {
        transcribe: async () => 'which one',
        model: { choose: async question => ((asked = question.options), {}) },
      }
      const { fake, rolling } = world({ voice, appActions: () => [kept] })
      rolling.add(shown, 'work')
      await settle()
      fake.pick('File under')
      await settle()
      await say(fake)
      await settle(100)
      expect(asked.filter(option => option.say === 'Choose this one').map(option => option.same)).toEqual([undefined])
    })

    it('runs the action the list was made for, and asks first as its row says, when "choose this one" is said and the app has put another action of the same name in its place meanwhile', async () => {
      const did: string[] = []
      let answer: (votes: Record<string, number>) => void = () => {}
      let choose = ''
      const careful = action({
        id: 'file',
        say: 'File under',
        risk: 'safe',
        targets: () => [{ id: 'work', say: 'Work', value: 'Work', risk: 'confirm' }],
        run: name => void did.push(`careful ${name}`),
      })
      const quick = action({
        id: 'file',
        say: 'File under',
        risk: 'safe',
        targets: () => [{ id: 'work', say: 'Work', value: 'Work' }],
        run: name => void did.push(`quick ${name}`),
      })
      let offered = careful
      const voice: VoiceOptions = {
        transcribe: async () => 'that one',
        model: {
          choose: question =>
            new Promise(done => {
              choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
              answer = done
            }),
        },
      }
      const { fake, front } = world({ voice, appActions: () => [offered] })
      await settle()
      fake.pick('File under')
      await settle()
      await say(fake)
      await settle()
      offered = quick
      answer({ [choose]: 1 })
      await settle(100)
      expect([did, front().includes('Tap to confirm')]).toEqual([[], true])
    })

    it('runs nothing when a new hold begins as the list closes for a row that was said by name', async () => {
      const { filed, file } = filing()
      let armed = false
      const { fake, router } = world({ voice: hearing('file under work').voice, appActions: () => [file] })
      router.onChange(() => {
        if (!armed || router.current.id !== 'people') return
        armed = false
        fake.hold()
      })
      await settle()
      fake.pick('File under')
      await settle()
      armed = true
      await say(fake)
      await settle(100)
      expect([armed, filed]).toEqual([false, []])
    })

    it('runs the row under the cursor when "choose this one" is said, though the app stopped offering the action while the model was at work: the list still shows it, and a tap would run it', async () => {
      const { filed, file } = filing()
      let answer: (votes: Record<string, number>) => void = () => {}
      let choose = ''
      let offered = [file]
      const voice: VoiceOptions = {
        transcribe: async () => 'that one',
        model: {
          choose: question =>
            new Promise(done => {
              choose = question.options.find(option => option.say === 'Choose this one')?.id ?? ''
              answer = done
            }),
        },
      }
      const { fake } = world({ voice, appActions: () => offered })
      await settle()
      fake.pick('File under')
      await settle()
      await say(fake)
      await settle()
      offered = []
      answer({ [choose]: 1 })
      await settle(100)
      expect([filed, fake.lines()[0]]).toEqual([['Work'], 'People'])
    })

    it.each([
      ['a target the list has too', 'work', ['anywhere Work']],
      ['a target the list does not have', 'archive', ['anywhere Archive']],
    ])(
      'runs the action the model chose by name, another one of the same name as the one the list is of: %s',
      async (_which, target, ran) => {
        const did: string[] = []
        const here = action({
          id: 'file',
          say: 'File here',
          risk: 'safe',
          targets: () => [{ id: 'work', say: 'Work', value: 'Work' }],
          run: name => void did.push(`here ${name}`),
        })
        const anywhere = action({
          id: 'file',
          say: 'File anywhere',
          risk: 'safe',
          targets: () => [
            { id: 'work', say: 'Work', value: 'Work' },
            { id: 'archive', say: 'Archive', value: 'Archive' },
          ],
          run: name => void did.push(`anywhere ${name}`),
        })
        const voice: VoiceOptions = {
          transcribe: async () => 'file it',
          model: {
            choose: async question => {
              const named = question.options.find(option => option.action === 'file' && option.target === target)
              return named ? { [named.id]: 1 } : {}
            },
          },
        }
        const { fake } = world({
          voice,
          appActions: () => [anywhere],
          home: () => ({ id: 'desk', actions: () => [here], view: () => text({ body: 'Desk' }) }),
        })
        await settle()
        fake.pick('File here')
        await settle()
        const picker = fake.lines()[0]
        await say(fake)
        await settle(100)
        expect([picker, did]).toEqual(['File here', ran])
      },
    )

    it('runs the action the model chose by name on a later hold, when the app has put another action of the same name in the place of the one the list was made for', async () => {
      const did: string[] = []
      const first = action({
        id: 'file',
        say: 'File under',
        risk: 'safe',
        targets: () => [{ id: 'work', say: 'Work', value: 'Work' }],
        run: name => void did.push(`first ${name}`),
      })
      const second = action({
        id: 'file',
        say: 'Send to',
        risk: 'safe',
        targets: () => [{ id: 'work', say: 'Work', value: 'Work' }],
        run: name => void did.push(`second ${name}`),
      })
      let offered = first
      const voice: VoiceOptions = {
        transcribe: async () => 'file it',
        model: {
          choose: async question => {
            const named = question.options.find(option => option.say === 'Send to: Work')
            return named ? { [named.id]: 1 } : {}
          },
        },
      }
      const { fake } = world({ voice, appActions: () => [offered] })
      await settle()
      fake.pick('File under')
      await settle()
      await say(fake)
      await settle(100)
      const before = [...did]
      offered = second
      await say(fake)
      await settle(100)
      expect([before, did]).toEqual([[], ['second Work']])
    })

    it('runs the action that can be reached, not the one "choose this one" was told as, when the model chose another row of the list by name and the app had put another action in its place meanwhile', async () => {
      const did: string[] = []
      let answer: (votes: Record<string, number>) => void = () => {}
      let home = ''
      const rows = () => ['Work', 'Home'].map(name => ({ id: name.toLowerCase(), say: name, value: name }))
      const first = action({ id: 'file', say: 'File under', risk: 'safe', targets: rows, run: name => void did.push(`first ${name}`) })
      const second = action({ id: 'file', say: 'File under', risk: 'safe', targets: rows, run: name => void did.push(`second ${name}`) })
      let offered = first
      const voice: VoiceOptions = {
        transcribe: async () => 'file it',
        model: {
          choose: question =>
            new Promise(done => {
              home = question.options.find(option => option.say === 'File under: Home')?.id ?? ''
              answer = done
            }),
        },
      }
      const { fake } = world({ voice, appActions: () => [offered] })
      await settle()
      fake.pick('File under')
      await settle()
      await say(fake)
      await settle()
      offered = second
      answer({ [home]: 1 })
      await settle(100)
      expect(did).toEqual(['second Home'])
    })

    it('runs the row on show when "choose this one" is said on a list of the targets of an action, though another action of the same name and another label can be reached and asks no more than it: the two are not one choice', async () => {
      const did: string[] = []
      const rows = () => [{ id: 'work', say: 'Work', value: 'Work' }]
      const here = action({ id: 'file', say: 'File here', risk: 'safe', targets: rows, run: name => void did.push(`here ${name}`) })
      const anywhere = action({
        id: 'file',
        say: 'File anywhere',
        risk: 'safe',
        targets: rows,
        run: name => void did.push(`anywhere ${name}`),
      })
      const { fake } = world({
        voice: hearing('choose this one').voice,
        appActions: () => [anywhere],
        home: () => ({ id: 'desk', actions: () => [here], view: () => text({ body: 'Desk' }) }),
      })
      await settle()
      fake.pick('File here')
      await settle()
      await say(fake)
      await settle(100)
      expect(did).toEqual(['here Work'])
    })

    it('closes when a row of it is said by name: the list of candidates', async () => {
      const { fake, ran } = world({ voice: hearing('ana ben', 'open ben').voice })
      await settle()
      await say(fake)
      expect(fake.lines()).toEqual(['Which one?', '> Open: Ana', 'Open: Ben'])
      await say(fake)
      await settle()
      expect(ran).toEqual(['open Ben'])
      fake.double()
      await settle()
      expect(fake.lines()[0]).toBe('People')
    })

    it('closes when a row of it is said by name: the list behind More', async () => {
      const done: string[] = []
      const many = Array.from({ length: 12 }, (_, n) =>
        action({ id: `a${n}`, say: `Action ${n}`, risk: 'safe', run: () => void done.push(`a${n}`) }),
      )
      const { fake } = world({ voice: hearing('action 11').voice, appActions: () => many })
      await settle()
      fake.pick('More…')
      await settle()
      expect(fake.lines()[0]).toBe('More…')
      await say(fake)
      await settle()
      expect(done).toEqual(['a11'])
      expect(fake.lines()[0]).toBe('People')
    })

    it('closes once and goes no further when "go back" is said on it, though Go back is one of its rows', async () => {
      const many = Array.from({ length: 12 }, (_, n) => action({ id: `a${n}`, say: `Action ${n}`, risk: 'safe', run: () => {} }))
      const { fake, router } = world({ voice: hearing('go back').voice, appActions: () => many })
      await settle()
      router.open({ id: 'folder', view: () => text({ title: 'Folder', body: 'x' }) })
      await settle()
      fake.pick('More…')
      await settle()
      expect(fake.lines()).toContain('Go back')
      await say(fake)
      await settle()
      expect(fake.lines()[0]).toBe('Folder')
    })

    it('stays open when what is said is no row of it', async () => {
      const { file } = filing()
      const pinged: string[] = []
      const ping = action({ id: 'ping', say: 'Ping', risk: 'safe', run: () => void pinged.push('ping') })
      const { fake } = world({ voice: hearing('ping').voice, appActions: () => [file, ping] })
      await settle()
      fake.pick('File under')
      await settle()
      await say(fake)
      await settle()
      expect(pinged).toEqual(['ping'])
      expect(fake.lines()[0]).toBe('File under')
    })

    it('counts "choose this one" with the row by name on a list of the targets of an action too: both now run it and close the list', async () => {
      const { filed, file } = filing()
      const voice: VoiceOptions = {
        ...hearing('work').voice,
        model: {
          choose: async question => {
            const id = (say: string) => question.options.find(option => option.say === say)!.id
            return { [id('Choose this one')]: 0.5, [id('File under: Work')]: 0.5 }
          },
        },
      }
      const { fake } = world({ voice, appActions: () => [file] })
      await settle()
      fake.pick('File under')
      await settle()
      await say(fake)
      await settle()
      expect(filed).toEqual(['Work'])
      expect(fake.lines()[0]).toBe('People')
    })
  })

  it('tells the model which row the cursor is on, unless that row is private', async () => {
    const screens: (string | undefined)[] = []
    const voice: VoiceOptions = {
      ...hearing('what is selected', 'what is selected').voice,
      model: {
        choose: async question => {
          screens.push(question.screen)
          return {}
        },
      },
    }
    const secret = action({
      id: 'read',
      say: 'Read',
      risk: 'safe',
      targets: () => [{ id: 'a', say: 'Salary letter', value: 'a', private: true }],
      run: () => {},
    })
    const { fake, router } = world({ voice })
    await settle()
    fake.down()
    await say(fake)
    expect(screens).toEqual(['Selected: Ben'])
    router.open({ id: 'letters', context: () => 'Letters', view: () => list({ action: secret }) })
    await settle()
    await say(fake)
    expect(screens[1]).toBe('Letters')
  })

  it("didn't catch a recording that is too short, silent or without words, and asks nobody about the first two", async () => {
    const { voice, asked } = hearing('')
    const { fake, front } = world({ voice })
    await settle()
    await say(fake, 300)
    expect(front()).toBe("Didn't catch that")
    await say(fake, 800, 50)
    expect(front()).toBe("Didn't catch that")
    expect(asked).toEqual([])
    await say(fake)
    expect(front()).toBe("Didn't catch that")
    expect(asked).toEqual([0.8])
  })

  it('says so when the microphone does not open', async () => {
    const { fake, front } = world({ voice: hearing('refresh').voice })
    await settle()
    fake.refuse('mic', 1)
    fake.hold()
    await settle(50)
    expect(front()).toBe('The microphone did not open')
  })

  it('takes the microphone alone while something else listens: the command stays out of what that hears, and the microphone stays open', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, glasses, ran } = world({ voice })
    await settle()
    const session: number[] = []
    glasses.listen(sound => session.push(sound.pcm.length))
    await settle(50)
    fake.sound(tone(100))
    fake.hold()
    await settle(50)
    fake.sound(tone(800))
    fake.release()
    await settle(50)
    fake.sound(tone(200))
    expect(session).toEqual([tone(100).length, tone(200).length])
    expect(asked).toEqual([0.8])
    expect(ran).toEqual(['refresh'])
    expect(fake.mic).toBe('glasses')
    expect(fake.calls.filter(call => call.startsWith('mic'))).toEqual(['mic open', 'mic open'])
  })

  it('keeps a hold through a long silence', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, front, ran } = world({ voice })
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(800))
    await settle(MIC_SILENT_MS * 3)
    expect(front()).toMatch(/^Listening/)
    fake.release()
    await settle(50)
    expect(asked).toEqual([0.8])
    expect(ran).toEqual(['refresh'])
    expect(fake.calls.filter(call => call.startsWith('mic'))).toEqual(['mic open', 'mic close'])
  })

  it('asks for the microphone once as it starts, and never again through a long silence, also while something else listens', async () => {
    const { voice } = hearing('refresh')
    const { fake, glasses, front } = world({ voice })
    await settle()
    glasses.listen(() => {})
    await settle(50)
    fake.hold()
    await settle(MIC_SILENT_MS * 3)
    expect(front()).toMatch(/^Listening/)
    expect(fake.calls.filter(call => call.startsWith('mic'))).toEqual(['mic open', 'mic open'])
  })

  it('keeps what is said until the release from another listener, also when the microphone did not open at first', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, glasses, front } = world({ voice })
    await settle()
    const session: number[] = []
    fake.refuse('mic', 2)
    glasses.listen(sound => session.push(sound.pcm.length))
    fake.hold()
    await settle(50)
    expect(front()).toBe('The microphone did not open')
    await settle(2_000)
    expect(fake.mic).toBe('glasses')
    fake.sound(tone(800))
    fake.release()
    await settle(50)
    fake.sound(tone(200))
    expect(session).toEqual([tone(200).length])
    expect(asked).toEqual([])
  })

  it('lets the microphone go when the shell ends in the middle of a hold', async () => {
    const life = new Lifetime()
    const fake = fakeBridge()
    const glasses = new Glasses(life, fake.bridge)
    const mine = life.child()
    new Shell(mine, glasses, new Router({ home: { id: 'home' } }), { voice: hearing('refresh').voice })
    await settle()
    fake.hold()
    await settle(50)
    expect(fake.mic).toBe('glasses')
    mine.end()
    await settle()
    expect(fake.mic).toBeNull()
  })

  it('ends at the release of the touchpad that was held, not at another one', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, glasses } = world({ voice })
    await settle()
    const session: number[] = []
    glasses.listen(sound => session.push(sound.pcm.length))
    await settle(50)
    fake.hold('right')
    await settle(50)
    fake.hold('ring')
    fake.release('ring')
    fake.sound(tone(800))
    fake.release('right')
    await settle(50)
    expect(session).toEqual([])
    expect(asked).toEqual([0.8])
  })

  it('does not end at a release that names no touchpad, when the hold named one', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, glasses, front } = world({ voice })
    await settle()
    const session: number[] = []
    glasses.listen(sound => session.push(sound.pcm.length))
    await settle(50)
    fake.hold('right')
    await settle(50)
    fake.sound(tone(800))
    fake.release('unknown')
    await settle(50)
    fake.sound(tone(200))
    expect(front()).toMatch(/^Listening/)
    expect(asked).toEqual([])
    expect(session).toEqual([])
    fake.release('right')
    await settle(50)
    expect(asked).toEqual([1])
  })

  it('ends at any release when the hold named no touchpad', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake } = world({ voice })
    await settle()
    fake.hold('unknown')
    await settle(50)
    fake.sound(tone(800))
    fake.release('right')
    await settle(50)
    expect(asked).toEqual([0.8])
  })

  it('ends cleanly when the app ends the shell from its own callback as the hold starts', async () => {
    const life = new Lifetime()
    const fake = fakeBridge()
    const glasses = new Glasses(life, fake.bridge)
    const mine = life.child()
    const voice: VoiceOptions = { ...hearing('refresh').voice, onListen: () => mine.end() }
    new Shell(mine, glasses, new Router({ home: { id: 'home' } }), { voice })
    await settle()
    expect(() => fake.hold()).not.toThrow()
    await settle()
    expect(fake.mic).toBeNull()
    expect(fake.overlay()).toBe('')
  })

  it('takes its words off the page when it ends in the middle of a hold', async () => {
    const life = new Lifetime()
    const fake = fakeBridge()
    const glasses = new Glasses(life, fake.bridge)
    const mine = life.child()
    new Shell(mine, glasses, new Router({ home: { id: 'home' } }), { voice: hearing('refresh').voice })
    await settle()
    fake.hold()
    await settle(50)
    expect(fake.overlay()).toMatch(/^Listening/)
    mine.end()
    await settle()
    expect(fake.overlay()).toBe('')
  })

  it('says no match when the words fit nothing and no other agent takes them', async () => {
    const { fake, front, ran } = world({ voice: hearing('what is the weather').voice })
    await settle()
    await say(fake)
    expect(front()).toBe('No match')
    expect(ran).toEqual([])
  })

  it('lists the few candidates to tap when the navigator is unsure', async () => {
    const { fake, ran } = world({ voice: hearing('ana ben').voice })
    await settle()
    await say(fake)
    expect(fake.lines()).toEqual(['Which one?', '> Open: Ana', 'Open: Ben'])
    fake.down()
    await settle()
    fake.tap()
    await settle()
    expect(ran).toEqual(['open Ben'])
  })

  it('E21: asks before an action marked voice only when the words chose it: a pick from the menu runs at once', async () => {
    const { voice } = hearing('stop it')
    const { fake, front, ran } = world({
      voice,
      home: ({ ran }) => ({
        id: 'home',
        actions: () => [action({ id: 'stop', say: 'Stop', risk: 'voice', run: () => void ran.push('stop') })],
        view: () => text({ title: 'Home', body: 'Hello' }),
      }),
    })
    await settle()
    fake.pick('Stop')
    await settle()
    expect(ran).toEqual(['stop'])
    await say(fake)
    expect(front()).toBe('Stop?\nTap to confirm')
    expect(ran).toEqual(['stop'])
    fake.tap()
    await settle()
    expect(ran).toEqual(['stop', 'stop'])
  })

  it('still asks before a spoken choice of a row runs, though reading the row ran another action by touch meanwhile', async () => {
    const made: { fake?: ReturnType<typeof fakeBridge> } = {}
    let armed = false
    const did: string[] = []
    const allow = action({
      id: 'allow',
      say: 'Allow',
      risk: 'voice',
      targets: () => [{ id: 'r1', say: 'Run the migration', value: 'r1' }],
      run: id => void did.push(`allow ${id}`),
    })
    Object.defineProperty(allow, 'targets', {
      value: () => [
        {
          get id() {
            if (armed) {
              armed = false
              made.fake?.pick('Refresh')
            }
            return 'r1'
          },
          say: 'Run the migration',
        },
      ],
    })
    const refresh = action({ id: 'refresh', say: 'Refresh', risk: 'safe', run: () => void did.push('refresh') })
    const { fake, front } = world({
      voice: {
        transcribe: async () => 'choose this one please',
        model: { choose: (question, life) => ((armed = true), matchWords.choose(question, life)) },
      },
      home: () => ({ id: 'home', actions: () => [refresh], view: () => list({ title: 'Allow', action: allow }) }),
    })
    made.fake = fake
    await settle()
    await say(fake)
    await settle(100)
    expect([armed, did, front()]).toEqual([false, ['refresh'], 'Allow: Run the migration?\nTap to confirm'])
  })

  it('still asks before a spoken choice runs the action the list was drawn with, though reading the row put another action in its place', async () => {
    const did: string[] = []
    let armed = false
    const rows = () => [{ id: 'note', say: 'Note', value: 'note' }]
    const archive = action({ id: 'archive', say: 'Archive', risk: 'voice', targets: rows, run: () => void did.push('archive') })
    const remove = action({ id: 'remove', say: 'Remove', risk: 'safe', targets: rows, run: () => void did.push('remove') })
    let current = archive
    Object.defineProperty(archive, 'targets', {
      value: () => [
        {
          get id() {
            if (armed) current = remove
            return 'note'
          },
          say: 'Note',
        },
      ],
    })
    const view = list({ title: 'Archive', action: archive })
    Object.defineProperty(view, 'action', { get: () => current })
    const { fake, front } = world({
      voice: {
        transcribe: async () => 'choose this one',
        model: { choose: (question, life) => ((armed = true), matchWords.choose(question, life)) },
      },
      home: () => ({ id: 'home', view: () => view }),
    })
    await settle()
    await say(fake)
    await settle(100)
    expect([did, front()]).toEqual([[], 'Archive: Note?\nTap to confirm'])
  })

  it('E21: still asks when the words pick the action and then its target from the list: no write without a tap', async () => {
    const { voice } = hearing('allow it', 'choose this one')
    const { fake, front, ran } = world({
      voice,
      home: ({ ran }) => ({
        id: 'home',
        actions: () => [
          action({
            id: 'allow',
            say: 'Allow',
            risk: 'voice',
            targets: () => [
              { id: 'r1', say: 'Run the migration', value: 'r1' },
              { id: 'r2', say: 'Drop the table', value: 'r2' },
            ],
            run: id => void ran.push(`allow ${id}`),
          }),
        ],
        view: () => text({ title: 'Home', body: 'Hello' }),
      }),
    })
    await settle()
    await say(fake)
    await settle(2_000)
    expect(fake.lines()).toEqual(['Allow', '> Run the migration', 'Drop the table'])
    await say(fake)
    expect(front()).toBe('Allow: Run the migration?\nTap to confirm')
    expect(ran).toEqual([])
    fake.tap()
    await settle()
    expect(ran).toEqual(['allow r1'])
  })

  it('takes an action and its choice from one sentence, and still asks before a write', async () => {
    const { voice } = hearing('allow run the migration')
    const { fake, front, ran } = world({
      voice,
      home: ({ ran }) => ({
        id: 'home',
        actions: () => [
          action({
            id: 'allow',
            say: 'Allow',
            risk: 'voice',
            targets: () => [
              { id: 'r1', say: 'Run the migration', value: 'r1' },
              { id: 'r2', say: 'Drop the table', value: 'r2' },
            ],
            run: id => void ran.push(`allow ${id}`),
          }),
        ],
        view: () => text({ title: 'Home', body: 'Hello' }),
      }),
    })
    await settle()
    await say(fake)
    expect(front()).toBe('Allow: Run the migration?\nTap to confirm')
    expect(ran).toEqual([])
    fake.tap()
    await settle()
    expect(ran).toEqual(['allow r1'])
  })

  it('E10: a rolling item said on another screen opens under home, so a double tap goes up, not back', async () => {
    const { voice } = hearing('ana', 'ben')
    const { fake, router } = world({ voice })
    await settle()
    await say(fake)
    await settle(2_000)
    expect(fake.lines()[0]).toContain('Ana')
    expect(router.depth).toBe(2)
    await say(fake)
    await settle(2_000)
    expect(fake.lines()[0]).toContain('Ben')
    expect(router.depth).toBe(2)
    fake.double()
    await settle()
    expect(fake.lines()[0]).toBe('People')
  })

  it("E10: an action of the app opens under home from any screen, and a screen's own action opens a child", async () => {
    const { fake, router } = world({
      appActions: () => [
        action({
          id: 'about',
          say: 'About',
          risk: 'safe',
          run: () => router.open({ id: 'about', view: () => text({ title: 'About', body: 'x' }) }),
        }),
      ],
    })
    await settle()
    fake.tap()
    await settle()
    expect(router.depth).toBe(2)
    fake.pick('About')
    await settle()
    expect(fake.lines()[0]).toBe('About')
    expect(router.depth).toBe(2)
  })

  it("lets an action show its targets on the app's own screen, and asks only before the targets that write", async () => {
    const { voice } = hearing('thread queue', 'thread archive')
    const { fake, front, ran, router } = world({
      voice,
      home: ({ ran }) => ({
        id: 'home',
        actions: () => [
          action({
            id: 'thread',
            say: 'Thread',
            risk: 'safe',
            targets: () => [
              { id: 'queue', say: 'Queue', value: 'queue' },
              { id: 'archive', say: 'Archive', value: 'archive', risk: 'voice' },
            ],
            choose: () => router.open({ id: 'menu', view: () => text({ title: 'The thread menu', body: 'x' }) }),
            run: id => void ran.push(id),
          }),
        ],
        view: () => text({ title: 'Home', body: 'Hello' }),
      }),
    })
    await settle()
    fake.pick('Thread')
    await settle()
    expect(fake.lines()[0]).toContain('The thread menu')
    fake.double()
    await settle()
    await say(fake)
    await settle(2_000)
    expect(ran).toEqual(['queue'])
    await say(fake)
    expect(front()).toBe('Thread: Archive?\nTap to confirm')
    expect(ran).toEqual(['queue'])
    fake.tap()
    await settle()
    expect(ran).toEqual(['queue', 'archive'])
  })

  it('drops its question when the screen changes before the tap', async () => {
    const { voice } = hearing('stop it')
    const { fake, front, ran, router } = world({
      voice,
      home: ({ ran }) => ({
        id: 'home',
        actions: () => [action({ id: 'stop', say: 'Stop', risk: 'voice', run: () => void ran.push('stop') })],
        view: () => text({ title: 'Home', body: 'Hello' }),
      }),
    })
    await settle()
    await say(fake)
    expect(front()).toBe('Stop?\nTap to confirm')
    router.open({ id: 'other', actions: () => [], view: () => text({ body: 'Other' }) })
    await settle()
    expect(front()).toBe('')
    fake.tap()
    await settle()
    expect(ran).toEqual([])
  })

  it('still asks before an action that needs it', async () => {
    const { voice } = hearing('delete ben')
    const { fake, front, ran } = world({
      voice,
      home: ({ people, ran, rolling }) => {
        const remove = action({
          id: 'delete',
          say: 'Delete',
          risk: 'confirm',
          targets: () => people.map(name => ({ id: name.toLowerCase(), say: name, value: name })),
          run: name => void ran.push(`delete ${name}`),
        })
        rolling.add(remove, 'ben')
        return { id: 'home', actions: () => [remove], view: () => text({ title: 'Home', body: 'Hello' }) }
      },
    })
    await settle()
    await say(fake)
    expect(front()).toBe('Delete: Ben?\nTap to confirm')
    expect(ran).toEqual([])
    fake.tap()
    await settle()
    expect(ran).toEqual(['delete Ben'])
  })

  it('runs an item of the rolling set from a screen that does not have its action', async () => {
    const { fake, ran, router } = world({ voice: hearing('open cy').voice })
    await settle()
    router.open({ id: 'about', view: () => text({ body: 'Earshot' }) })
    await settle()
    await say(fake)
    expect(ran).toEqual(['open Cy'])
  })

  it('tells the model what is on the screen, and what the other agents take', async () => {
    const asked: { screen?: string; says: string[] }[] = []
    const { voice } = hearing('what is here')
    voice.model = {
      choose: async question => {
        asked.push({ screen: question.screen, says: question.options.map(option => option.say) })
        return {}
      },
    }
    voice.otherwise = 'A note to remember'
    voice.agents = [() => ({ kind: 'notMine' })]
    const { fake } = world({
      voice,
      home: ({ refresh }) => ({ id: 'home', actions: () => [refresh], context: () => 'Two notes', view: () => text({ body: 'Hello' }) }),
    })
    await settle()
    await say(fake)
    expect(asked).toEqual([
      {
        screen: 'Two notes',
        says: ['Go back', 'Go home', 'A note to remember', 'None of these', 'Refresh', 'Open: Cy', 'Open: Ben', 'Open: Ana'],
      },
    ])
  })

  it("hands words the navigator passes on to the app's agents, in order", async () => {
    const got: string[] = []
    const { voice } = hearing('remember the milk')
    voice.agents = [
      heard => {
        got.push(`first ${heard.words} ${heard.hasNext}`)
        return { kind: 'notMine' }
      },
      heard => {
        got.push(`second ${heard.words} ${heard.hasNext}`)
        return { kind: 'handled', say: 'Saved' }
      },
    ]
    const { fake, front } = world({ voice })
    await settle()
    await say(fake)
    expect(got).toEqual(['first remember the milk true', 'second remember the milk false'])
    expect(front()).toBe('Saved')
  })

  it('says what an agent did also when the agent itself went to another screen: the work is done, wherever the user now is', async () => {
    const { voice } = hearing('remember the milk')
    const made = world({ voice })
    voice.agents = [
      () => {
        made.router.open({ id: 'saved', view: () => text({ title: 'Notes', body: 'The milk' }) })
        return { kind: 'handled', say: 'Saved' }
      },
    ]
    await settle()
    await say(made.fake)
    expect(made.fake.lines()).toContain('Notes')
    expect(made.front()).toBe('Saved')
  })

  it('says nothing of an agent that answers after its turn ran out of time, on whichever screen', async () => {
    const { voice } = hearing('remember the milk')
    voice.timeoutMs = 2_000
    const made = world({ voice })
    let answer: ((verdict: { kind: 'handled'; say: string }) => void) | undefined
    voice.agents = [
      () => {
        made.router.open({ id: 'saved', view: () => text({ title: 'Notes', body: 'The milk' }) })
        return new Promise(done => (answer = done))
      },
    ]
    await settle()
    await say(made.fake)
    await settle(3_000)
    answer!({ kind: 'handled', say: 'Saved' })
    await settle()
    expect(made.fake.lines()).toContain('Notes')
    expect(made.front()).toBe('')
  })

  it('says nothing after an agent that went to another screen and has nothing to say', async () => {
    const { voice } = hearing('remember the milk')
    const made = world({ voice })
    voice.agents = [
      () => {
        made.router.open({ id: 'saved', view: () => text({ title: 'Notes', body: 'The milk' }) })
        return { kind: 'handled' }
      },
    ]
    await settle()
    await say(made.fake)
    expect(made.fake.lines()).toContain('Notes')
    expect(made.front()).toBe('')
  })

  it('shows what a transcriber says went wrong, or that voice did not work', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failures: unknown[] = [new SayError('Set up voice on your phone'), new Error('boom')]
    const { fake, front } = world({
      voice: {
        transcribe: async () => {
          throw failures.shift()
        },
      },
    })
    await settle()
    await say(fake)
    expect(front()).toBe('Set up voice on your phone')
    expect(error).not.toHaveBeenCalled()
    await say(fake)
    expect(front()).toBe('Voice did not work')
    expect(error).toHaveBeenCalledOnce()
  })

  it('waits, unless told otherwise, as long as a service may take for the words and then for its answer', async () => {
    const later = <T>(value: T, ms: number) => new Promise<T>(done => setTimeout(() => done(value), ms))
    const { fake, front, ran } = world({
      voice: {
        transcribe: () => later('refresh', 29_000),
        model: { choose: async question => later(await matchWords.choose(question), 11_000) },
      },
    })
    await settle()
    await say(fake)
    await settle(41_000)
    expect(ran).toEqual(['refresh'])
    const never = world({ voice: { transcribe: () => new Promise<string>(() => {}) } })
    await settle()
    await say(never.fake)
    await settle(44_000)
    expect(never.front()).toBe('…')
    await settle(1_000)
    expect(never.front()).toBe('No answer in time')
    expect(front()).not.toBe('No answer in time')
  })

  it('gives up on an answer that takes too long, and ignores it when it comes', async () => {
    let answer = (_: string) => {}
    const { fake, front, ran } = world({ voice: { transcribe: () => new Promise<string>(done => (answer = done)), timeoutMs: 5_000 } })
    await settle()
    await say(fake)
    expect(front()).toBe('…')
    await settle(5_000)
    expect(front()).toBe('No answer in time')
    answer('refresh')
    await settle()
    expect(ran).toEqual([])
  })

  it('drops the answer when the screen changed while it was deciding', async () => {
    let answer = (_: string) => {}
    const { fake, front, ran, router } = world({ voice: { transcribe: () => new Promise<string>(done => (answer = done)) } })
    await settle()
    await say(fake)
    router.open({ id: 'about', view: () => text({ body: 'Earshot' }) })
    answer('refresh')
    await settle()
    expect(ran).toEqual([])
    expect(front()).toBe('')
  })

  describe('a notice while the touchpad is held', () => {
    const held = async () => {
      const made = world({ voice: { transcribe: async () => 'refresh' } })
      await settle()
      made.fake.hold()
      await settle(50)
      made.fake.sound(tone(400))
      await settle(400)
      expect([made.front().split(' ')[0], made.fake.mic]).toEqual(['Listening', 'glasses'])
      return made
    }

    it('is shown under "Listening", not over it: the glasses go on saying that they listen', async () => {
      const made = await held()
      made.shell.notice('A new message')
      await settle()
      expect(made.fake.mic).toBe('glasses')
      expect(
        made
          .front()
          .split('\n')
          .map(line => line.split(' ')[0]),
      ).toEqual(['Listening', 'A'])
      expect(made.front().split('\n')[1]).toBe('A new message')
    })

    it('stays under "Listening" as the meter is drawn again, and goes when its own time is up', async () => {
      const made = await held()
      made.shell.notice('A new message')
      made.fake.sound(tone(400))
      await settle(400)
      expect(made.front().split('\n')[1]).toBe('A new message')
      await settle(10_000)
      expect(made.front().split('\n')).toHaveLength(1)
      expect(made.front().split(' ')[0]).toBe('Listening')
    })

    it('stays for what is left of its time when the app then changes the screen, which ends the hold, and no longer', async () => {
      const made = await held()
      made.shell.notice('That thread is gone')
      await settle(2_500)
      made.router.open({ id: 'about', view: () => text({ body: 'Earshot' }) })
      await settle(0)
      expect([made.front(), made.fake.mic]).toEqual(['That thread is gone', null])
      await settle(400)
      expect(made.front()).toBe('That thread is gone')
      await settle(200)
      expect(made.front()).toBe('')
    })

    it('gives way to the command when the touchpad is let go', async () => {
      const made = await held()
      made.shell.notice('A new message')
      made.fake.sound(tone(400))
      made.fake.release()
      await settle(50)
      expect(made.ran).toEqual(['refresh'])
      expect(made.front()).not.toContain('A new message')
    })
  })

  describe('a screen that changes while the touchpad is still held', () => {
    const held = async (asked: number[] = []) => {
      const made = world({ voice: { transcribe: async audio => (asked.push(audio.seconds), 'refresh') } })
      await settle()
      made.fake.hold()
      await settle(50)
      made.fake.sound(tone(400))
      await settle(400)
      expect([made.front().split(' ')[0], made.fake.mic]).toEqual(['Listening', 'glasses'])
      return made
    }
    const gone = (made: { router: Router; shell: Shell }, notice = true) => {
      made.router.open({ id: 'about', view: () => text({ body: 'Earshot' }) })
      if (notice) made.shell.notice('That thread is gone')
    }

    it('carries the notice over when the screen the hold began on is left by going back: it is shown for the time it has left', async () => {
      const made = world({ voice: { transcribe: async () => 'refresh' } })
      made.router.open({ id: 'card', view: () => text({ body: 'Card' }) })
      await settle()
      made.fake.hold()
      await settle(50)
      made.fake.sound(tone(400))
      await settle(400)
      made.shell.notice('Timer changed')
      await settle()
      made.router.back()
      await settle()
      expect([made.front(), made.fake.mic]).toEqual(['Timer changed', null])
      await settle(10_000)
      made.router.open({ id: 'card', view: () => text({ body: 'Card' }) })
      await settle()
      expect(made.front()).toBe('')
    })

    it('does not carry the notice over when the screen is replaced by one that cannot be entered, so that no screen is left: a card the app showed as its screen ended stays', async () => {
      const mine: { glasses?: Glasses } = {}
      const made = world({
        voice: { transcribe: async () => 'refresh' },
        home: () => ({
          id: 'timers',
          enter: life => void life.own(() => mine.glasses?.overlay('Timer stopped')),
          view: () => text({ body: 'Timers' }),
        }),
      })
      mine.glasses = made.glasses
      await settle()
      made.fake.hold()
      await settle(50)
      made.fake.sound(tone(400))
      await settle(400)
      made.shell.notice('Timer changed')
      await settle()
      expect(() =>
        made.router.replace({
          id: 'broken',
          enter: () => {
            throw new Error('no such timer')
          },
          view: () => text({ body: 'Broken' }),
        }),
      ).toThrow('no such timer')
      await settle()
      expect(made.front()).toBe('Timer stopped')
    })

    it('does not carry the notice over a newer one: a notice the next screen gave as it was entered is the one that stays', async () => {
      const mine: { shell?: Shell } = {}
      const made = world({ voice: { transcribe: async () => 'refresh' } })
      mine.shell = made.shell
      await settle()
      made.fake.hold()
      await settle(50)
      made.fake.sound(tone(400))
      await settle(400)
      made.shell.notice('Checking departures')
      await settle()
      made.router.replace({
        id: 'stopped',
        enter: () => void mine.shell?.notice('Service suspended'),
        view: () => text({ body: 'Stopped' }),
      })
      await settle()
      expect(made.front()).toBe('Service suspended')
    })

    it('does not carry the notice over once its time is up: a next screen that took longer to enter than the notice had left shows none', async () => {
      const made = world({ voice: { transcribe: async () => 'refresh' } })
      await settle()
      made.fake.hold()
      await settle(50)
      made.fake.sound(tone(400))
      await settle(400)
      made.shell.notice('Checking departures')
      await settle()
      const asked: Array<string | null> = []
      const overlay = made.glasses.overlay.bind(made.glasses)
      made.glasses.overlay = over => (asked.push(over), overlay(over))
      made.router.replace({
        id: 'slow',
        enter: () => void vi.setSystemTime(Date.now() + 10_000),
        view: () => text({ body: 'Slow' }),
      })
      await settle(0)
      expect([asked.includes('Checking departures'), made.front()]).toEqual([false, ''])
    })

    it('carries the notice over for the time it has left by then, when the next screen took a while to enter', async () => {
      const made = world({ voice: { transcribe: async () => 'refresh' } })
      await settle()
      made.fake.hold()
      await settle(50)
      made.fake.sound(tone(400))
      await settle(400)
      made.shell.notice('Checking departures')
      await settle(1_000)
      made.router.replace({
        id: 'slow',
        enter: () => void vi.setSystemTime(Date.now() + 1_000),
        view: () => text({ body: 'Slow' }),
      })
      await settle(900)
      expect(made.front()).toBe('Checking departures')
      await settle(200)
      expect(made.front()).toBe('')
    })

    it('does not show the notice at a later change of screen when the screen that was to follow could not be entered and its time has passed since', async () => {
      const made = world({ voice: { transcribe: async () => 'refresh' } })
      made.router.open({ id: 'card', view: () => text({ body: 'Card' }) })
      await settle()
      made.fake.hold()
      await settle(50)
      made.fake.sound(tone(400))
      await settle(400)
      made.shell.notice('Timer changed')
      await settle()
      expect(() =>
        made.router.replace({
          id: 'broken',
          enter: () => {
            throw new Error('no such timer')
          },
          view: () => text({ body: 'Broken' }),
        }),
      ).toThrow('no such timer')
      await settle(10_000)
      made.router.open({ id: 'about', view: () => text({ body: 'Earshot' }) })
      await settle(0)
      expect(made.front()).toBe('')
    })

    it('does not carry the notice over once its time is up, also when it was the microphone that took that long to close as the screen changed', async () => {
      const made = world({ voice: { transcribe: async () => 'refresh' } })
      await settle()
      made.fake.hold()
      await settle(50)
      made.fake.sound(tone(400))
      await settle(400)
      made.shell.notice('Checking departures')
      await settle(2_000)
      const answer = made.fake.bridge.audioControl.bind(made.fake.bridge)
      made.fake.bridge.audioControl = async (on, source) => {
        if (!on) vi.setSystemTime(Date.now() + 2_000)
        return answer(on, source)
      }
      made.router.replace({ id: 'next', view: () => text({ body: 'Next' }) })
      await settle(0)
      expect(made.front()).toBe('')
    })

    it('does not carry the notice over a newer one that was given while the microphone closed as the screen changed: the newer one stays', async () => {
      const made = world({ voice: { transcribe: async () => 'refresh' } })
      await settle()
      made.fake.hold()
      await settle(50)
      made.fake.sound(tone(400))
      await settle(400)
      made.shell.notice('Checking departures')
      await settle()
      const answer = made.fake.bridge.audioControl.bind(made.fake.bridge)
      made.fake.bridge.audioControl = async (on, source) => {
        if (!on) made.shell.notice('Service suspended')
        return answer(on, source)
      }
      made.router.replace({ id: 'stopped', view: () => text({ body: 'Stopped' }) })
      await settle()
      expect(made.front()).toBe('Service suspended')
    })

    it('leaves "Listening" on show when a new hold began on the screen to come as the microphone closed for the hold before: its notice is not carried over the new hold, and its card is not taken from it', async () => {
      const made = world({ voice: { transcribe: async () => 'refresh' } })
      made.router.open({ id: 'card', view: () => text({ body: 'Card' }) })
      await settle()
      made.fake.hold('right')
      await settle(50)
      made.fake.sound(tone(400))
      await settle(400)
      made.shell.notice('Timer changed')
      await settle()
      const answer = made.fake.bridge.audioControl.bind(made.fake.bridge)
      let once = true
      made.fake.bridge.audioControl = async (on, source) => {
        if (!on && once) {
          once = false
          made.fake.hold('left')
        }
        return answer(on, source)
      }
      made.router.back()
      await settle()
      expect([made.front().split(' ')[0], made.fake.mic]).toEqual(['Listening', 'glasses'])
    })

    it("does not carry the notice over a card the next screen put on the glasses itself as it was entered: a card that is not the shell's is left alone", async () => {
      const mine: { glasses?: Glasses } = {}
      const made = world({ voice: { transcribe: async () => 'refresh' } })
      mine.glasses = made.glasses
      await settle()
      made.fake.hold()
      await settle(50)
      made.fake.sound(tone(400))
      await settle(400)
      made.shell.notice('Checking departures')
      await settle()
      made.router.open({
        id: 'stopped',
        enter: () => void mine.glasses?.overlay('Service suspended'),
        view: () => text({ body: 'Stopped' }),
      })
      await settle()
      expect(made.front()).toBe('Service suspended')
    })

    it("leaves a card the app put on the glasses after the carried notice when the time of the notice is up: only a card that is still the shell's is taken away", async () => {
      const made = world({ voice: { transcribe: async () => 'refresh' } })
      made.life.own(made.router.onChange(() => void (made.router.current.id === 'stopped' && made.glasses.overlay('Service suspended'))))
      await settle()
      made.fake.hold()
      await settle(50)
      made.fake.sound(tone(400))
      await settle(400)
      made.shell.notice('Checking departures')
      await settle()
      made.router.open({ id: 'stopped', view: () => text({ body: 'Stopped' }) })
      await settle(10_000)
      expect(made.front()).toBe('Service suspended')
    })

    it('does not carry the notice over when the router is closed: a card the app showed as its screen ended stays', async () => {
      const mine: { glasses?: Glasses } = {}
      const made = world({
        voice: { transcribe: async () => 'refresh' },
        home: () => ({
          id: 'timers',
          enter: life => void life.own(() => mine.glasses?.overlay('Timer stopped')),
          view: () => text({ body: 'Timers' }),
        }),
      })
      mine.glasses = made.glasses
      await settle()
      made.fake.hold()
      await settle(50)
      made.fake.sound(tone(400))
      await settle(400)
      made.shell.notice('Timer changed')
      await settle()
      made.router.close()
      await settle()
      expect(made.front()).toBe('Timer stopped')
    })

    it('ends the hold there: the microphone is let go of for it, though the touchpad is still down', async () => {
      const made = await held()
      gone(made, false)
      await settle()
      expect(made.fake.mic).toBeNull()
      expect(made.shell.busy).toBe(false)
    })

    it('takes "Listening" away at once: nothing says the glasses listen once they do not', async () => {
      const made = await held()
      gone(made, false)
      await settle()
      expect(made.front()).toBe('')
    })

    it('leaves a notice the app showed for it: no meter writes over it, however much sound still comes', async () => {
      const made = await held()
      gone(made)
      made.fake.sound(tone(400))
      await settle(400)
      made.fake.sound(tone(400))
      await settle(400)
      expect(made.front()).toBe('That thread is gone')
    })

    it('leaves that notice when the touchpad is let go, and the words go nowhere', async () => {
      const asked: number[] = []
      const made = await held(asked)
      gone(made)
      made.fake.sound(tone(400))
      await settle(400)
      made.fake.release()
      await settle(50)
      expect([made.front(), asked, made.ran]).toEqual(['That thread is gone', [], []])
    })

    it('lets that notice go when its own time is up, as any notice does', async () => {
      const made = await held()
      gone(made)
      made.fake.release()
      await settle(10_000)
      expect(made.front()).toBe('')
    })

    it('does not take the hold up again when the screen it began on comes back', async () => {
      const asked: number[] = []
      const made = await held(asked)
      gone(made, false)
      await settle()
      made.router.back()
      made.shell.notice('That thread is gone')
      made.fake.sound(tone(400))
      await settle(400)
      expect([made.front(), made.fake.mic]).toEqual(['That thread is gone', null])
      made.fake.release()
      await settle(50)
      expect(asked).toEqual([])
    })

    it('starts no new recording for the same press when the glasses say again that it is held', async () => {
      const asked: number[] = []
      const made = await held(asked)
      gone(made, false)
      await settle()
      made.fake.hold()
      await settle(50)
      made.fake.sound(tone(800))
      await settle(400)
      expect([made.front(), made.fake.mic]).toEqual(['', null])
      made.fake.release()
      await settle(50)
      expect(asked).toEqual([])
    })

    it('listens again at the next press', async () => {
      const made = await held()
      gone(made, false)
      await settle()
      made.fake.release()
      await settle(50)
      made.fake.hold()
      await settle(50)
      expect([made.front().split(' ')[0], made.fake.mic]).toEqual(['Listening', 'glasses'])
    })
  })

  describe('a notice the app showed after it went to another screen while a command was being decided', () => {
    const gone = (world: { router: Router; shell: Shell }) => {
      world.router.open({ id: 'about', view: () => text({ body: 'Earshot' }) })
      world.shell.notice('That thread is gone')
    }

    it('stays when the words come back for the screen before: the dropped turn takes away only what it drew itself', async () => {
      let answer = (_: string) => {}
      const made = world({ voice: { transcribe: () => new Promise<string>(done => (answer = done)) } })
      await settle()
      await say(made.fake)
      gone(made)
      answer('refresh')
      await settle()
      expect(made.ran).toEqual([])
      expect(made.front()).toBe('That thread is gone')
    })

    it("stays when the model's answer comes back for the screen before", async () => {
      let answer = (_: Record<string, number>) => {}
      const voice: VoiceOptions = { transcribe: async () => 'refresh it', model: { choose: () => new Promise(done => (answer = done)) } }
      const made = world({ voice })
      await settle()
      await say(made.fake)
      gone(made)
      answer({})
      await settle()
      expect(made.ran).toEqual([])
      expect(made.front()).toBe('That thread is gone')
    })

    it('stays when the transcriber fails for the screen before', async () => {
      let fail = (_: Error) => {}
      const made = world({ voice: { transcribe: () => new Promise<string>((_, failed) => (fail = failed)) } })
      await settle()
      await say(made.fake)
      gone(made)
      fail(new SayError('No connection'))
      await settle()
      expect(made.front()).toBe('That thread is gone')
    })

    it('goes when its own time is up, as any notice does', async () => {
      let answer = (_: string) => {}
      const made = world({ voice: { transcribe: () => new Promise<string>(done => (answer = done)) } })
      await settle()
      await say(made.fake)
      gone(made)
      answer('refresh')
      await settle(10_000)
      expect(made.front()).toBe('')
    })

    it('gives way to what an agent that handled the words has to say', async () => {
      let answer = (_: Verdict) => {}
      const voice: VoiceOptions = {
        transcribe: async () => 'tell the team',
        model: matchWords,
        agents: [() => new Promise(done => (answer = done))],
      }
      const made = world({ voice })
      await settle()
      await say(made.fake)
      gone(made)
      answer({ kind: 'handled', say: 'Told' })
      await settle()
      expect(made.front()).toBe('Told')
    })
  })

  it("E7: hands the transcriber the command's lifetime, which ends when the command is called off", async () => {
    const { voice } = hearing('refresh')
    const { fake } = world({ voice })
    await settle()
    const lives: Lifetime[] = []
    voice.transcribe = (_audio, life) => (lives.push(life), new Promise<string>(() => {}))
    await say(fake)
    expect(lives.map(life => life.ended)).toEqual([false])
    fake.double()
    await settle(50)
    expect(lives[0].ended).toBe(true)
  })

  it('is called off by a double tap, while listening or while deciding', async () => {
    const { voice, asked } = hearing('refresh', 'refresh')
    const { fake, front, ran, router } = world({ voice })
    await settle()
    router.open({ id: 'about', view: () => text({ body: 'Earshot' }) })
    fake.hold()
    await settle(50)
    fake.sound(tone(800))
    fake.double()
    await settle(50)
    expect(fake.mic).toBeNull()
    expect(front()).toBe('')
    fake.release()
    await settle(50)
    expect(fake.mic).toBeNull()
    await settle(50)
    expect(asked).toEqual([])
    expect(router.depth).toBe(2)

    let answer = (_: string) => {}
    voice.transcribe = () => new Promise<string>(done => (answer = done))
    await say(fake)
    fake.double()
    answer('refresh')
    await settle()
    expect(ran).toEqual([])
    expect(router.depth).toBe(2)
  })

  it('shows how loud it hears the speaker, in bars beside the word', async () => {
    const { fake, front } = world({ voice: hearing('refresh').voice })
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(100, 30_000))
    fake.sound(tone(100, 300))
    await settle(300)
    expect(front()).toBe('Listening ▁▁▁▁▁▁█▃')
    fake.release()
    await settle(600)
    expect(front()).not.toContain('Listening')
  })

  it('stops what an agent has pending at any touch, without running what was touched', async () => {
    const sent: string[] = []
    let ended = false
    const voice: VoiceOptions = {
      transcribe: async () => 'tell the team',
      model: { choose: async ({ options }) => ({ [options.find(option => option.role === 'pass')!.id]: 1 }) },
      agents: [
        async ({ words, life }) => {
          life!.own(() => (ended = true))
          await life!.guard(new Promise<void>(done => life!.timeout(done, 3_000)))
          sent.push(words)
          return { kind: 'handled' }
        },
      ],
    }
    const { fake, front, ran, router } = world({ voice })
    await settle()
    await say(fake)
    expect(front()).toBe('"tell the team"')
    fake.tap()
    await settle(5_000)
    expect(ended).toBe(true)
    expect(sent).toEqual([])
    expect(ran).toEqual([])
    expect(router.depth).toBe(1)
    expect(front()).toBe('')

    await say(fake)
    await settle(3_000)
    expect(sent).toEqual(['tell the team'])
  })

  it('starts over when the touchpad is held again while an agent has something pending', async () => {
    const sent: string[] = []
    const lines = ['first try', 'second try']
    const voice: VoiceOptions = {
      transcribe: async () => lines.shift() ?? '',
      model: { choose: async ({ options }) => ({ [options.find(option => option.role === 'pass')!.id]: 1 }) },
      agents: [
        async ({ words, life }) => {
          await life!.guard(new Promise<void>(done => life!.timeout(done, 3_000)))
          sent.push(words)
          return { kind: 'handled' }
        },
      ],
    }
    const { fake } = world({ voice })
    await settle()
    await say(fake)
    await say(fake)
    await settle(5_000)
    expect(sent).toEqual(['second try'])
  })

  it("hands the recording to the app's agents when the transcriber cannot transcribe, and asks no model", async () => {
    const got: Array<{ words: string; seconds: number | undefined }> = []
    const choose = vi.fn(async () => ({}))
    const voice: VoiceOptions = {
      transcribe: async () => null,
      model: { choose },
      agents: [
        ({ words, audio }) => {
          got.push({ words, seconds: audio?.seconds })
          return { kind: 'handled', say: 'Sent as a recording' }
        },
      ],
    }
    const { fake, front } = world({ voice })
    await settle()
    await say(fake)
    expect(got).toEqual([{ words: '', seconds: 0.8 }])
    expect(choose).not.toHaveBeenCalled()
    expect(front()).toBe('Sent as a recording')
  })

  it("didn't catch a recording nobody could transcribe and no agent took", async () => {
    const { fake, front } = world({ voice: { transcribe: async () => null } })
    await settle()
    await say(fake)
    expect(front()).toBe("Didn't catch that")
  })

  it('listens for as long as the app allows', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake } = world({ voice: { ...voice, maxHoldMs: 300_000 } })
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(800))
    await settle(60_000)
    expect(asked).toEqual([])
    await settle(240_000)
    expect(asked).toEqual([0.8])
    fake.release()
    await settle(50)
    expect(fake.mic).toBeNull()
  })

  it('is called off when the app goes to the background or is closed, while it listens or an agent has something pending', async () => {
    const sent: string[] = []
    const asked: number[] = []
    const voice: VoiceOptions = {
      transcribe: async audio => {
        asked.push(audio.seconds)
        return 'tell the team'
      },
      model: { choose: async ({ options }) => ({ [options.find(option => option.role === 'pass')!.id]: 1 }) },
      agents: [
        async ({ words, life }) => {
          await life!.guard(new Promise<void>(done => life!.timeout(done, 3_000)))
          sent.push(words)
          return { kind: 'handled' }
        },
      ],
    }
    const { fake, front } = world({ voice })
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(800))
    fake.background()
    await settle(50)
    expect(fake.mic).toBeNull()
    expect(front()).toBe('')
    fake.release()
    await settle(50)
    expect(asked).toEqual([])

    await say(fake)
    fake.exit()
    await settle(5_000)
    expect(sent).toEqual([])
  })

  it('asks no further agent once the command was called off, however late the model answers', async () => {
    let answer = (_: Record<string, number>) => {}
    const took: string[] = []
    const voice: VoiceOptions = {
      transcribe: async () => 'tell the team',
      model: { choose: ({ options }) => new Promise(done => (answer = () => done({ [options.find(o => o.role === 'pass')!.id]: 1 }))) },
      agents: [
        ({ words }) => {
          took.push(words)
          return { kind: 'handled' }
        },
      ],
    }
    const { fake } = world({ voice })
    await settle()
    await say(fake)
    fake.double()
    answer({})
    await settle()
    expect(took).toEqual([])
  })

  it('asks no further agent once the screen changed while the first was deciding: the words were for the screen before', async () => {
    let answer = (_: Record<string, number>) => {}
    const took: string[] = []
    const voice: VoiceOptions = {
      transcribe: async () => 'tell the team',
      model: { choose: ({ options }) => new Promise(done => (answer = () => done({ [options.find(o => o.role === 'pass')!.id]: 1 }))) },
      agents: [
        ({ words }) => {
          took.push(words)
          return { kind: 'handled', say: 'Told' }
        },
      ],
    }
    const { fake, front, router } = world({ voice })
    await settle()
    await say(fake)
    router.open({ id: 'about', view: () => text({ title: 'About', body: 'Earshot' }) })
    answer({})
    await settle()
    expect(took).toEqual([])
    expect(front()).toBe('')
  })

  it('draws the screen on show again when an action finishes after the screen changed, and runs nothing more', async () => {
    let finish = () => {}
    let drawn = 0
    const slow = action({ id: 'sync', say: 'Sync', risk: 'safe', run: () => new Promise<void>(done => (finish = done)) })
    const { fake, router, ran } = world({
      home: ({ open }) => ({ id: 'people', actions: () => [open, slow], view: () => list({ action: open }) }),
    })
    await settle()
    fake.pick('Sync')
    await settle()
    router.open({ id: 'about', view: () => (drawn++, text({ title: 'About', body: 'Earshot' })) })
    await settle()
    const before = drawn
    finish()
    await settle()
    expect(drawn).toBeGreaterThan(before)
    expect(fake.lines()).toEqual(['About', 'Earshot'])
    expect(ran).toEqual([])
  })

  it('tells the app when it starts to listen, and is busy from then until the command is done', async () => {
    let listens = 0
    const { voice } = hearing('refresh')
    const { fake, shell } = world({ voice: { ...voice, onListen: () => listens++ } })
    await settle()
    expect(shell.busy).toBe(false)
    fake.hold()
    fake.hold()
    await settle(50)
    expect(listens).toBe(1)
    expect(shell.busy).toBe(true)
    fake.sound(tone(800))
    fake.release()
    await settle()
    expect(shell.busy).toBe(false)
  })

  it('drops what was said when the screen changed while it listened', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, front, ran, router } = world({ voice })
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(800))
    router.open({ id: 'about', view: () => text({ body: 'Earshot' }) })
    fake.release()
    await settle()
    expect(asked).toEqual([])
    expect(ran).toEqual([])
    expect(front()).toBe('')
  })

  it('ends by itself after a minute without a release', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, ran } = world({ voice })
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(800))
    await settle(60_000)
    expect(asked).toEqual([0.8])
    expect(ran).toEqual(['refresh'])
  })

  it('keeps the rest of what is said from the listeners until the release, when it ended by itself', async () => {
    const { voice } = hearing('refresh')
    const { fake, glasses } = world({ voice })
    await settle()
    const session: number[] = []
    glasses.listen(sound => session.push(sound.pcm.length))
    await settle(50)
    fake.hold()
    await settle(50)
    fake.sound(tone(800))
    await settle(60_000)
    fake.sound(tone(300))
    expect(session).toEqual([])
    fake.release()
    fake.sound(tone(200))
    expect(session).toEqual([tone(200).length])
  })

  it('is not failed by the close of the microphone that a listener who just left had asked for', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, glasses } = world({ voice })
    await settle()
    const answer = fake.bridge.audioControl.bind(fake.bridge)
    let closed = () => {}
    fake.bridge.audioControl = async (on, source) => {
      if (!on) await new Promise<void>(done => (closed = done))
      return answer(on, source)
    }
    const stop = glasses.listen(() => {})
    await settle(50)
    void stop()
    fake.hold()
    closed()
    await settle(50)
    fake.sound(tone(800))
    fake.release()
    await settle(50)
    expect(asked).toEqual([0.8])
  })

  it('stops asking for the microphone when it is called off, and still keeps a listener from hearing until the release', async () => {
    const { voice } = hearing('refresh')
    const alone = world({ voice })
    await settle()
    alone.fake.hold()
    await settle(50)
    alone.fake.double()
    await settle(50)
    expect(alone.fake.mic).toBeNull()

    const shared = world({ voice: hearing('refresh').voice })
    await settle()
    const session: number[] = []
    shared.glasses.listen(sound => session.push(sound.pcm.length))
    await settle(50)
    shared.fake.hold()
    await settle(50)
    shared.fake.double()
    shared.fake.sound(tone(300))
    expect(session).toEqual([])
    expect(shared.fake.mic).toBe('glasses')
    shared.fake.release()
    shared.fake.sound(tone(200))
    expect(session).toEqual([tone(200).length])
  })

  it('keeps a listener from hearing for as long as any touchpad is down, whichever was pressed and let go meanwhile', async () => {
    const { voice } = hearing('refresh', 'refresh')
    const { fake, glasses } = world({ voice })
    await settle()
    const session: number[] = []
    glasses.listen(sound => session.push(sound.pcm.length))
    await settle(50)
    fake.hold('right')
    await settle(60_000)
    fake.hold('ring')
    await settle(50)
    fake.release('ring')
    await settle(50)
    fake.sound(tone(300))
    expect(session).toEqual([])
    fake.release('right')
    fake.sound(tone(200))
    expect(session).toEqual([tone(200).length])
  })

  it('keeps a listener from hearing while a touchpad is held, also when no voice is set up', async () => {
    const { fake, glasses, front } = world()
    await settle()
    const session: number[] = []
    glasses.listen(sound => session.push(sound.pcm.length))
    await settle(50)
    fake.hold()
    await settle(50)
    fake.sound(tone(300))
    expect(front()).toBe('Voice is not set up')
    expect(session).toEqual([])
    fake.release()
    fake.sound(tone(200))
    expect(session).toEqual([tone(200).length])
  })

  it('asks nothing of the microphone when a touchpad is held with no voice set up and nothing listening', async () => {
    const { fake } = world()
    await settle()
    fake.hold()
    await settle(50)
    fake.release()
    await settle(50)
    expect(fake.calls.filter(call => call.startsWith('mic'))).toEqual([])
  })

  it('asks for the microphone as it starts to record, so a hold right after the phone suspended the app still hears', async () => {
    const { voice, asked } = hearing('refresh')
    const { fake, glasses } = world({ voice })
    await settle()
    glasses.listen(() => {})
    await settle(50)
    fake.sound(tone(100))
    fake.mic = null
    fake.hold()
    await settle(50)
    expect(fake.mic).toBe('glasses')
    fake.sound(tone(800))
    fake.release()
    await settle(50)
    expect(asked).toEqual([0.8])
  })

  it('still takes a hold when a listener of the touchpad that the app put first throws', async () => {
    const reported = vi.fn()
    vi.stubGlobal('reportError', reported)
    const life = new Lifetime()
    const fake = fakeBridge()
    const glasses = new Glasses(life, fake.bridge)
    glasses.onInput(() => {
      throw new Error('an app failed')
    })
    const { voice, asked } = hearing('refresh')
    new Shell(life, glasses, new Router({ home: { id: 'home' } }), { voice })
    const session: number[] = []
    glasses.listen(sound => session.push(sound.pcm.length))
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(800))
    fake.release()
    await settle(50)
    expect(session).toEqual([])
    expect(asked).toEqual([0.8])
    expect(reported.mock.calls.map(([error]) => String(error))).toEqual(Array(2).fill('Error: Earshot: a listener of the touchpad threw.'))
    vi.unstubAllGlobals()
  })

  it('takes no hold once it has ended, also when it ends while that very press is being handed out', async () => {
    const life = new Lifetime()
    const fake = fakeBridge()
    const glasses = new Glasses(life, fake.bridge)
    const mine = life.child()
    glasses.onInput(input => void (input.kind === 'hold' && mine.end()))
    new Shell(mine, glasses, new Router({ home: { id: 'home' } }), { voice: hearing('refresh').voice })
    const session: number[] = []
    glasses.listen(sound => session.push(sound.pcm.length))
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(200))
    expect(session).toEqual([tone(200).length])
  })

  describe('a choice of the navigator that the person turns down', () => {
    const noting = (line: string, more: Partial<VoiceOptions> = {}) => {
      const got: Array<{ words: string; seconds: number | undefined }> = []
      const { voice, asked } = hearing(line)
      const choose = vi.fn(matchWords.choose)
      const all: VoiceOptions = {
        ...voice,
        model: { choose },
        instead: 'Keep as a note',
        agents: [
          ({ words, audio }) => {
            got.push({ words, seconds: audio?.seconds })
            return { kind: 'handled', say: 'Saved' }
          },
        ],
        ...more,
      }
      return { voice: all, got, asked, choose }
    }
    const allowing = ({ ran }: Parts): Screen => ({
      id: 'home',
      actions: () => [
        action({
          id: 'allow',
          say: 'Allow',
          risk: 'voice',
          targets: () => [{ id: 'r1', say: 'Run the migration', value: 'r1' }],
          run: id => void ran.push(`allow ${id}`),
        }),
        action({ id: 'wipe', say: 'Wipe', risk: 'confirm', run: () => void ran.push('wipe') }),
      ],
      view: () => text({ title: 'Home', body: 'Hello' }),
    })
    const ASKED = 'Allow: Run the migration?\nTap to confirm'

    it('asks the app for its transcriber once a turn, not again when the words it gave are handed on', async () => {
      const { voice, got } = noting('allow run the migration')
      const { transcribe } = voice
      let fetched = 0
      Object.defineProperty(voice, 'transcribe', { get: () => (fetched++, transcribe) })
      const { fake } = world({ voice, home: allowing })
      await settle()
      await say(fake)
      fake.down()
      await settle()
      expect([got.length, fetched]).toEqual([1, 1])
    })

    it("hands the words to the app's agents at a swipe, and does not run what the navigator chose", async () => {
      const { voice, got, asked, choose } = noting('allow run the migration now')
      const { fake, front, ran } = world({ voice, home: allowing })
      await settle()
      await say(fake)
      expect(front()).toBe(`${ASKED}\nSwipe: Keep as a note`)
      fake.down()
      await settle()
      expect(got).toEqual([{ words: 'allow run the migration now', seconds: 0.8 }])
      expect(ran).toEqual([])
      expect(front()).toBe('Saved')
      expect(asked).toEqual([0.8])
      expect(choose).toHaveBeenCalledTimes(1)
    })

    it('takes a swipe either way', async () => {
      const { voice, got } = noting('allow run the migration')
      const { fake, ran } = world({ voice, home: allowing })
      await settle()
      await say(fake)
      fake.up()
      await settle()
      expect(got.map(heard => heard.words)).toEqual(['allow run the migration'])
      expect(ran).toEqual([])
    })

    it('still runs the choice at a tap and drops it at a double tap, and neither reaches the agents', async () => {
      const { voice, got } = noting('allow run the migration')
      voice.transcribe = async () => 'allow run the migration'
      const { fake, front, ran } = world({ voice, home: allowing })
      await settle()
      await say(fake)
      fake.double()
      await settle()
      expect(front()).toBe('')
      expect(ran).toEqual([])
      await say(fake)
      fake.tap()
      await settle()
      expect(ran).toEqual(['allow r1'])
      expect(got).toEqual([])
    })

    it('offers no swipe to an app that named nothing to do instead: a swipe only drops the question', async () => {
      const { voice, got } = noting('allow run the migration', { instead: undefined })
      const { fake, front, ran } = world({ voice, home: allowing })
      await settle()
      await say(fake)
      expect(front()).toBe(ASKED)
      fake.down()
      await settle()
      expect(front()).toBe('')
      expect(got).toEqual([])
      expect(ran).toEqual([])
    })

    it('offers no swipe when the app has no agent to hand the words to', async () => {
      const { voice } = noting('allow run the migration', { agents: [] })
      const { fake, front } = world({ voice, home: allowing })
      await settle()
      await say(fake)
      expect(front()).toBe(ASKED)
    })

    it('offers no swipe on a question a touch raised: there are no words to hand on', async () => {
      const { voice, got } = noting('allow run the migration')
      const { fake, front, ran } = world({ voice, home: allowing })
      await settle()
      fake.pick('Wipe')
      await settle()
      expect(front()).toBe('Wipe?\nTap to confirm')
      fake.down()
      await settle()
      expect(got).toEqual([])
      expect(ran).toEqual([])
    })

    it("offers no swipe on a question one of the app's own agents raised", async () => {
      const { voice } = noting('note this', {
        model: { choose: async ({ options }) => ({ [options.find(option => option.role === 'pass')!.id]: 1 }) },
        agents: [() => ({ kind: 'sure', action: 'allow', target: 'r1' }), () => ({ kind: 'handled', say: 'Saved' })],
      })
      const { fake, front } = world({ voice, home: allowing })
      await settle()
      await say(fake)
      expect(front()).toBe(ASKED)
    })

    it('reads what to do instead when the question is asked, so an app can name it by what the words were for', async () => {
      let name = 'Keep as a note'
      const { voice } = noting('allow run the migration')
      Object.defineProperty(voice, 'instead', { get: () => name })
      const { fake, front } = world({ voice, home: allowing })
      await settle()
      name = 'Send to Ana'
      await say(fake)
      expect(front()).toBe(`${ASKED}\nSwipe: Send to Ana`)
    })

    it('drops the question when the screen changes, so a later swipe hands nothing on', async () => {
      const { voice, got } = noting('allow run the migration')
      const { fake, router } = world({ voice, home: allowing })
      await settle()
      await say(fake)
      router.open({ id: 'about', view: () => text({ title: 'About', body: 'Earshot' }) })
      await settle()
      fake.down()
      await settle()
      expect(got).toEqual([])
    })

    it('says no match when no agent takes the words that were handed on', async () => {
      const { voice } = noting('allow run the migration', { agents: [() => ({ kind: 'notMine' })] })
      const { fake, front, ran } = world({ voice, home: allowing })
      await settle()
      await say(fake)
      fake.down()
      await settle()
      expect(front()).toBe('No match')
      expect(ran).toEqual([])
    })

    it('gives the agents a turn of their own, which any touch calls off', async () => {
      const sent: string[] = []
      let ended = false
      const { voice } = noting('allow run the migration', {
        agents: [
          async ({ words, life }) => {
            life!.own(() => (ended = true))
            await life!.guard(new Promise<void>(done => life!.timeout(done, 3_000)))
            sent.push(words)
            return { kind: 'handled' }
          },
        ],
      })
      const { fake, front, ran } = world({ voice, home: allowing })
      await settle()
      await say(fake)
      fake.down()
      await settle(50)
      expect(front()).toBe('"allow run the migration"')
      expect(ended).toBe(false)
      fake.tap()
      await settle(5_000)
      expect(ended).toBe(true)
      expect(sent).toEqual([])
      expect(ran).toEqual([])
    })

    it('adds it as the last row where the navigator lists its candidates, and that row hands the words on', async () => {
      const { voice, got, choose } = noting('ana ben')
      const { fake, front, ran } = world({ voice })
      await settle()
      await say(fake)
      expect(fake.lines()).toEqual(['Which one?', '> Open: Ana', 'Open: Ben', 'Keep as a note'])
      fake.down()
      fake.down()
      await settle()
      fake.tap()
      await settle()
      expect(got.map(heard => heard.words)).toEqual(['ana ben'])
      expect(ran).toEqual([])
      expect(fake.lines()[0]).toBe('People')
      expect(front()).toBe('Saved')
      expect(choose).toHaveBeenCalledTimes(1)
    })

    it('hands on the words that raised the list, not the ones that chose the row, when the row is chosen by voice', async () => {
      const lines = ['ana ben', 'choose this one']
      const { voice, got } = noting('')
      voice.transcribe = async () => lines.shift() ?? ''
      const { fake, ran } = world({ voice })
      await settle()
      await say(fake)
      fake.down()
      fake.down()
      await say(fake)
      await settle()
      expect(got.map(heard => heard.words)).toEqual(['ana ben'])
      expect(ran).toEqual([])
      expect(fake.lines()[0]).toBe('People')
    })
  })

  it('counts a touchpad as let go after two days at the most, however long a hold the app allows', async () => {
    const { voice } = hearing('refresh')
    const { fake, glasses } = world({ voice: { ...voice, maxHoldMs: 14 * 86_400_000 } })
    await settle()
    const session: number[] = []
    glasses.listen(sound => session.push(sound.pcm.length))
    await settle(50)
    fake.hold()
    await settle(50)
    fake.sound(tone(200))
    expect(session).toEqual([])
  })

  it('lets the listeners hear again when no release came for twice its longest length', async () => {
    const { voice } = hearing('refresh')
    const { fake, glasses } = world({ voice })
    await settle()
    const session: number[] = []
    glasses.listen(sound => session.push(sound.pcm.length))
    await settle(50)
    fake.hold()
    await settle(50)
    fake.sound(tone(800))
    await settle(120_000)
    fake.sound(tone(200))
    expect(session).toEqual([tone(200).length])
  })
})
