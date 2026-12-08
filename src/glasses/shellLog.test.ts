import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { action, type Action } from '../action.js'
import { Lifetime } from '../lifetime.js'
import { createLog, type Log, type LogEvent } from '../log.js'
import { Router, type Screen } from '../router.js'
import { RelayError } from '../say.js'
import { list, text } from '../view.js'
import { fakeBridge } from './fake.js'
import { Glasses } from './glasses.js'
import { Shell, type VoiceOptions } from './shell.js'

const settle = async (ms = 400) => void (await vi.advanceTimersByTimeAsync(ms))
const tone = (ms: number, loudness = 8_000) => {
  const samples = new Int16Array((16_000 * ms) / 1000)
  for (let at = 0; at < samples.length; at++) samples[at] = Math.round(loudness * Math.sin(at / 5))
  return new Uint8Array(samples.buffer)
}
const of = (log: Log, k: string): LogEvent[] => log.entries().filter(e => e.k === k)

function world(voice?: VoiceOptions, failing = false) {
  const life = new Lifetime()
  const fake = fakeBridge()
  const log = createLog({ version: '1', storage: null, preset: 'development', actions: ['open', 'fail', 'risky'] })
  const glasses = new Glasses(life, fake.bridge, { log })
  const ran: string[] = []
  const open = action({
    id: 'open',
    say: 'Open',
    risk: 'safe',
    targets: () => ['Ana', 'Ben'].map(name => ({ id: name.toLowerCase(), say: name, value: name })),
    run: name => void ran.push(name),
  })
  const fail = action({
    id: 'fail',
    say: 'Fail',
    risk: 'safe',
    run: async () => {
      throw new Error('it broke')
    },
  })
  const risky = action({
    id: 'risky',
    say: 'Risky',
    risk: 'confirm',
    run: async () => {
      throw new Error('it broke')
    },
  })
  const locked = action({ id: 'locked', say: 'Locked', risk: 'safe', blocked: () => 'Locked for now', run: () => {} })
  const router = new Router({
    home: {
      id: 'people',
      actions: () => (failing ? [open, fail, risky, locked] : [open]),
      view: () => list({ title: 'People', action: open }),
    },
  })
  new Shell(life, glasses, router, voice ? { voice } : {})
  return { fake, log, ran, router }
}

const say = async (fake: ReturnType<typeof fakeBridge>, ms = 800, loudness = 8_000) => {
  fake.hold()
  await settle(50)
  fake.sound(tone(ms / 2, loudness))
  fake.sound(tone(ms / 2, loudness))
  fake.release()
  await settle(50)
}

beforeEach(() => void vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('a hold in the log', () => {
  it('logs the recording, the transcription and what the navigator made of it, never the words', async () => {
    const { fake, log, ran } = world({ transcribe: async () => 'open the private thread about Ben' })
    await settle()
    await say(fake)
    expect(ran).toEqual(['Ben'])
    expect(of(log, 'voice.hold')[0].d).toEqual({ outcome: 'recorded', seconds: 0.8 })
    expect(of(log, 'voice.stt')[0].d).toMatchObject({ outcome: 'heard', seconds: 0.8 })
    expect(of(log, 'voice.nav')[0].d).toMatchObject({ outcome: 'answered' })
    expect(of(log, 'voice.verdict')[0].d).toEqual({ kind: 'sure', agent: 0 })
    expect(JSON.stringify(log.entries())).not.toMatch(/private|Ben|thread about/)
  })

  it('logs a covered hold that a new press of its touchpad replaced as called off, and the new one as recorded', async () => {
    const { fake, log } = world({ transcribe: async () => 'open ben' })
    await settle()
    fake.hold('right')
    await settle(50)
    fake.sound(tone(400))
    fake.foreground()
    fake.hold('right')
    await settle(50)
    fake.sound(tone(800))
    fake.background()
    fake.release('right')
    await settle(50)
    expect(of(log, 'voice.hold').map(e => e.d.outcome)).toEqual(['calledOff', 'recorded'])
  })

  it('logs a hold the app left by changing the screen while it recorded', async () => {
    const { fake, log, router } = world({ transcribe: async () => 'open ben' })
    await settle()
    fake.hold()
    await settle(50)
    fake.sound(tone(400))
    router.open({
      id: 'elsewhere',
      view: () => list({ title: 'Else', action: action({ id: 'x', say: 'X', risk: 'safe', run: () => {} }) }),
    })
    await settle(50)
    fake.release()
    await settle(50)
    expect(of(log, 'voice.hold').map(e => e.d.outcome)).toEqual(['left'])
  })

  it("logs each turn's failure, also when two turns fail with the same error object", async () => {
    const shared = new Error('it broke')
    let turn = 0
    const { fake, log } = world({
      transcribe: async () => {
        if (turn++ === 0) throw shared
        return 'anything'
      },
      agents: [
        async () => {
          throw shared
        },
      ],
    })
    await settle()
    await say(fake)
    await settle(2_000)
    await say(fake)
    await settle()
    expect(of(log, 'voice.stt').filter(e => e.d.outcome === 'failed')).toHaveLength(1)
    expect(of(log, 'voice.failed')).toHaveLength(1)
  })

  it('logs a recording too short to send, which sends nothing', async () => {
    const { fake, log } = world({ transcribe: async () => 'open ben' })
    await settle()
    await say(fake, 100)
    expect(of(log, 'voice.hold')[0].d).toEqual({ outcome: 'short', seconds: 0.1 })
    expect(of(log, 'voice.stt')).toEqual([])
  })

  it('logs a hold with no voice set up', async () => {
    const { fake, log } = world()
    await settle()
    fake.hold()
    await settle(50)
    expect(of(log, 'voice.hold')[0].d).toEqual({ outcome: 'noVoice' })
  })

  it('keeps no word of an error a transcriber throws, quoted or not', async () => {
    const { fake, log } = world({
      transcribe: async () => {
        throw new Error('Call Sam at the clinic')
      },
    })
    await settle()
    await say(fake)
    expect(of(log, 'voice.stt')[0].d).toMatchObject({ outcome: 'failed', err: 'Error' })
    expect(JSON.stringify(log.entries())).not.toMatch(/Sam|clinic/)
  })

  it('logs nothing of a transcription that answers after its command was given up on', async () => {
    let answer = (_: string) => {}
    const { fake, log } = world({ transcribe: () => new Promise<string>(done => (answer = done)), timeoutMs: 2_000 })
    await settle()
    await say(fake)
    await settle(2_000)
    answer('open ben')
    await settle()
    expect(of(log, 'voice.stt')).toEqual([])
  })

  it('logs a voice command whose action failed', async () => {
    const { fake, log } = world({ transcribe: async () => 'fail' }, true)
    await settle()
    await say(fake)
    await settle()
    expect(of(log, 'app.action')[0]?.d).toMatchObject({ id: 'fail', via: 'voice', outcome: 'failed', err: 'Error' })
    expect(of(log, 'voice.failed')).toEqual([])
  })

  it("logs a failed transcription with the relay's status and no text of the error", async () => {
    const { fake, log } = world({
      transcribe: async () => {
        throw new RelayError('The upstream said: "open the private thread"', 429)
      },
    })
    await settle()
    await say(fake)
    const stt = of(log, 'voice.stt')[0]
    expect(stt).toMatchObject({ l: 'warn', d: { outcome: 'failed', status: 429, err: 'RelayError' } })
    expect(JSON.stringify(log.entries())).not.toContain('private')
  })

  it('logs a command given up on after its time', async () => {
    const { fake, log } = world({ transcribe: () => new Promise(() => {}), timeoutMs: 2_000 })
    await settle()
    await say(fake)
    await settle(2_000)
    expect(of(log, 'voice.slow')[0].d).toEqual({ ms: 2_000 })
  })

  it("gives the depth of the screen on show in the glasses' events, never its id, which may be a target's", async () => {
    const { log } = world()
    await settle()
    expect(of(log, 'glasses.draw')[0].d).toMatchObject({ depth: 1 })
    expect(JSON.stringify(log.entries())).not.toContain('people')
  })

  it('keeps no word of the name of an error a transcriber throws', async () => {
    const { fake, log } = world({
      transcribe: async () => {
        throw Object.assign(new Error('x'), { name: 'Private note' })
      },
    })
    await settle()
    await say(fake)
    expect(of(log, 'voice.stt')[0].d).toMatchObject({ outcome: 'failed', err: 'other' })
    expect(JSON.stringify(log.entries())).not.toContain('Private')
  })

  it('logs a voice command whose action asked first and failed after the tap', async () => {
    const { fake, log } = world({ transcribe: async () => 'risky' }, true)
    await settle()
    await say(fake)
    await settle()
    fake.tap()
    await settle()
    expect(of(log, 'app.action')[0]?.d).toMatchObject({ id: 'risky', via: 'voice', asked: true, outcome: 'failed', err: 'Error' })
    expect(of(log, 'voice.failed')).toEqual([])
  })
})

describe('actions in the log', () => {
  it('logs an action the wearer tapped with its id, how and how it ended, and nothing of its target', async () => {
    const { fake, log, ran } = world()
    await settle()
    fake.tap()
    await settle()
    expect(ran).toEqual(['Ana'])
    expect(of(log, 'app.action').map(e => e.d)).toEqual([
      { id: 'open', via: 'touch', risk: 'safe', asked: false, outcome: 'done', ms: expect.any(Number) },
    ])
    expect(JSON.stringify(of(log, 'app.action'))).not.toMatch(/ana|Ana/)
  })

  it('logs an action that was blocked, without the id of an action the app did not list', async () => {
    const { fake, log, ran } = world({ transcribe: async () => 'locked' }, true)
    await settle()
    await say(fake)
    await settle()
    expect(of(log, 'app.action').map(e => e.d)).toEqual([{ via: 'voice', risk: 'safe', asked: false, outcome: 'blocked', ms: 0 }])
    expect(ran).toEqual([])
  })
})

describe('the names of actions in the log', () => {
  it('names only the actions the app listed, so an id made from a private target never leaves the phone', async () => {
    const life = new Lifetime()
    const fake = fakeBridge()
    const log = createLog({ version: '1', storage: null, preset: 'development', actions: ['open'] })
    const glasses = new Glasses(life, fake.bridge, { log })
    const place = { id: 'home', say: 'Home', value: 'home', private: true }
    const go = action({ id: place.id, say: 'Go to Home', risk: 'safe', run: () => {} })
    const open = action({ id: 'open', say: 'Open', risk: 'safe', run: () => {} })
    const router = new Router({ home: { id: 'places', actions: () => [go, open], view: () => text({ title: 'Places', body: '' }) } })
    new Shell(life, glasses, router)
    await settle()
    fake.pick('Go to Home')
    await settle()
    fake.pick('Open')
    await settle()
    expect(of(log, 'app.action').map(e => e.d.id)).toEqual([undefined, 'open'])
    expect(JSON.stringify(log.entries()).toLowerCase()).not.toContain('home')
    life.end()
  })
})

describe('an action whose screen the wearer left', () => {
  it('logs how an action ended, done also when the wearer moved off its screen while it ran', async () => {
    const life = new Lifetime()
    const fake = fakeBridge()
    const log = createLog({ version: '1', storage: null, preset: 'development', actions: ['wait', 'next'] })
    const glasses = new Glasses(life, fake.bridge, { log })
    let finish = () => {}
    const wait = action({ id: 'wait', say: 'Wait', risk: 'safe', run: () => new Promise<void>(done => (finish = done)) })
    const router: Router = new Router({ home: { id: 'home', actions: () => [next], view: () => text({ title: 'Home', body: '' }) } })
    const next: Action = action({
      id: 'next',
      say: 'Next',
      risk: 'safe',
      run: () => router.open({ id: 'job', actions: () => [wait], view: () => text({ title: 'Job', body: '' }) }),
    })
    new Shell(life, glasses, router)
    await settle()
    fake.pick('Next')
    await settle()
    fake.pick('Wait')
    await settle()
    fake.double()
    await settle()
    finish()
    await settle()
    expect(of(log, 'app.action').map(e => [e.d.id, e.d.outcome])).toEqual([
      ['next', 'done'],
      ['wait', 'done'],
    ])
    life.end()
  })
})

describe('actions in the log, as the shell runs them', () => {
  const setUp = (actions: Action[], names: string[] = []) => {
    const life = new Lifetime()
    const fake = fakeBridge()
    const log = createLog({ version: '1', storage: null, preset: 'development', actions: names })
    const glasses = new Glasses(life, fake.bridge, { log })
    const router: Router = new Router({ home: { id: 'home', actions: () => actions, view: () => text({ title: 'Home', body: '' }) } })
    new Shell(life, glasses, router)
    return { life, fake, log, router }
  }

  it("does not name an action of the app whose id only looks like one of Earshot's", async () => {
    const { life, fake, log } = setUp([action({ id: 'earshot.home', say: 'Go', risk: 'safe', run: () => {} })])
    await settle()
    fake.pick('Go')
    await settle()
    expect(of(log, 'app.action').map(e => e.d.id)).toEqual([undefined])
    life.end()
  })

  it('is done when an input came while it ran but the action opened its own screen', async () => {
    let finish = () => {}
    let router: Router | undefined
    const next = action({
      id: 'next',
      say: 'Next',
      risk: 'safe',
      run: async () => {
        await new Promise<void>(done => (finish = done))
        router!.open({ id: 'results', view: () => text({ title: 'Results', body: '' }) })
      },
    })
    const set = setUp([next], ['next'])
    router = set.router
    await settle()
    set.fake.pick('Next')
    await settle()
    set.fake.foreground()
    await settle()
    finish()
    await settle()
    expect(of(set.log, 'app.action').map(e => e.d.outcome)).toEqual(['done'])
    set.life.end()
  })

  it('logs one action for a pick in More, the one picked', async () => {
    const many = Array.from({ length: 12 }, (_, i) => action({ id: `a${i}`, say: `Action ${i}`, risk: 'safe', run: () => {} }))
    const { life, fake, log } = setUp(
      many,
      many.map(one => one.id),
    )
    await settle()
    fake.pick(fake.menuItems().find(item => item.name.startsWith('More'))!.name)
    await settle()
    expect(of(log, 'app.action')).toEqual([])
    fake.tap()
    await settle()
    expect(of(log, 'app.action').map(e => e.d.id)).toEqual([expect.stringMatching(/^a\d+$/)])
    life.end()
  })
})

describe('the outcome of an action, from what moved', () => {
  it('is done when an action of the screen jumps away itself, and when an app-wide one ends after the wearer went back', async () => {
    let finish = () => {}
    let router: Router | undefined
    const summary = { id: 'summary', view: () => text({ title: 'Summary', body: '' }) }
    const jump = action({ id: 'jump', say: 'Jump', risk: 'safe', run: () => router!.jump(summary) })
    const slow = action({ id: 'slow', say: 'Slow', risk: 'safe', run: () => new Promise<void>(done => (finish = done)) })
    const child = { id: 'child', actions: () => [jump], view: () => text({ title: 'Child', body: '' }) }
    const go = action({ id: 'go', say: 'Go', risk: 'safe', run: () => router!.open(child) })
    const life = new Lifetime()
    const fake = fakeBridge()
    const log = createLog({ version: '1', storage: null, preset: 'development', actions: ['jump', 'slow', 'go'] })
    const glasses = new Glasses(life, fake.bridge, { log })
    router = new Router({ home: { id: 'home', actions: () => [go], view: () => text({ title: 'Home', body: '' }) }, actions: () => [slow] })
    new Shell(life, glasses, router)
    await settle()
    fake.pick('Go')
    await settle()
    fake.pick('Jump')
    await settle()
    router.open(child)
    await settle()
    fake.pick('Slow')
    await settle()
    fake.double()
    await settle()
    finish()
    await settle()
    expect(of(log, 'app.action').map(e => [e.d.id, e.d.outcome])).toEqual([
      ['go', 'done'],
      ['jump', 'done'],
      ['slow', 'done'],
    ])
    life.end()
  })

  it("logs an app's action whose id is the one Earshot's chooser has, and the action picked from Which one once", async () => {
    const life = new Lifetime()
    const fake = fakeBridge()
    const log = createLog({ version: '1', storage: null, preset: 'development', actions: ['earshot.actions', 'open'] })
    const glasses = new Glasses(life, fake.bridge, { log })
    const mine = action({ id: 'earshot.actions', say: 'Mine', risk: 'safe', run: () => {} })
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => ['Ana', 'Ben'].map(name => ({ id: name.toLowerCase(), say: name, value: name })),
      run: () => {},
    })
    const router = new Router({ home: { id: 'people', actions: () => [mine, open], view: () => list({ title: 'People', action: open }) } })
    new Shell(life, glasses, router, {
      voice: {
        transcribe: async () => 'open one of them',
        model: {
          choose: async question => {
            const [ana, ben] = ['ana', 'ben'].map(target => question.options.find(option => option.target === target))
            return ana && ben ? { [ana.id]: 0.5, [ben.id]: 0.5 } : {}
          },
        },
      },
    })
    await settle()
    await say(fake)
    await settle()
    const asked = fake.lines()[0]
    fake.tap()
    await settle()
    fake.pick('Mine')
    await settle()
    expect([asked, of(log, 'app.action').map(e => e.d.id)]).toEqual(['Which one?', ['open', 'earshot.actions']])
    life.end()
  })
})

describe('what the shell hands the log of an action', () => {
  it('is done when the wearer went back through the menu while it ran', async () => {
    let finish = () => {}
    let router: Router | undefined
    const slow = action({ id: 'slow', say: 'Slow', risk: 'safe', run: () => new Promise<void>(done => (finish = done)) })
    const child = { id: 'child', actions: () => [slow], view: () => text({ title: 'Child', body: '' }) }
    const go = action({ id: 'go', say: 'Go', risk: 'safe', run: () => router!.open(child) })
    const life = new Lifetime()
    const fake = fakeBridge()
    const log = createLog({ version: '1', storage: null, preset: 'development', actions: ['slow', 'go'] })
    router = new Router({ home: { id: 'home', actions: () => [go], view: () => text({ title: 'Home', body: '' }) } })
    new Shell(life, new Glasses(life, fake.bridge, { log }), router)
    await settle()
    fake.pick('Go')
    await settle()
    fake.pick('Slow')
    await settle()
    fake.pick('Go back')
    await settle()
    finish()
    await settle()
    expect(of(log, 'app.action').map(e => [e.d.id, e.d.outcome])).toEqual([
      ['go', 'done'],
      ['back', 'done'],
      ['slow', 'done'],
    ])
    life.end()
  })

  it("never hands a log an id the app did not list, nor one of Earshot's that the app took, and keeps that action in production", async () => {
    const life = new Lifetime()
    const fake = fakeBridge()
    const inner = createLog({ version: '1', storage: null, preset: 'production' })
    const added: unknown[] = []
    const add = (k: string, d: Record<string, unknown>) => (added.push(d), (inner.add as (k: string, d: unknown) => void)(k, d))
    const log = new Proxy(inner, {
      get: (target, key) => {
        if (key === 'add') return add
        const value = Reflect.get(target, key) as unknown
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
      },
    }) as Log
    const taken = action({ id: 'earshot.up', say: 'Up', risk: 'safe', run: () => {} })
    const secret = action({ id: 'home-of-ana', say: 'Home', risk: 'safe', run: () => {} })
    const router = new Router({ home: { id: 'home', actions: () => [taken, secret], view: () => text({ title: 'Home', body: '' }) } })
    new Shell(life, new Glasses(life, fake.bridge, { log }), router)
    await settle()
    fake.pick('Up')
    await settle()
    fake.pick('Home')
    await settle()
    expect(JSON.stringify(added)).not.toMatch(/earshot\.up|home-of-ana/)
    expect(of(inner, 'app.action')).toHaveLength(2)
    life.end()
  })
})

describe('how a run ended, whatever moved while it ran', () => {
  const setUp = (home: Screen, voice?: VoiceOptions) => {
    const life = new Lifetime()
    const fake = fakeBridge()
    const log = createLog({ version: '1', storage: null, preset: 'development', actions: ['go', 'slow', 'open', 'later'] })
    const router = new Router({ home })
    new Shell(life, new Glasses(life, fake.bridge, { log }), router, voice ? { voice } : {})
    return { life, fake, log, router }
  }
  const outcomes = (log: Log) => of(log, 'app.action').map(e => [e.d.id, e.d.outcome])

  it('is done when the wearer said Go back while it ran', async () => {
    let finish = () => {}
    let router: Router | undefined
    const slow = action({ id: 'slow', say: 'Slow', risk: 'safe', run: () => new Promise<void>(done => (finish = done)) })
    const child = { id: 'child', actions: () => [slow], view: () => text({ title: 'Child', body: '' }) }
    const go = action({ id: 'go', say: 'Go', risk: 'safe', run: () => router!.open(child) })
    const set = setUp(
      { id: 'home', actions: () => [go], view: () => text({ title: 'Home', body: '' }) },
      { transcribe: async () => 'go back' },
    )
    router = set.router
    await settle()
    set.fake.pick('Go')
    await settle()
    set.fake.pick('Slow')
    await settle()
    await say(set.fake)
    await settle()
    finish()
    await settle()
    expect(outcomes(set.log)).toEqual([
      ['go', 'done'],
      ['back', 'done'],
      ['slow', 'done'],
    ])
    set.life.end()
  })

  it('is done when another row of the same action went back while it ran', async () => {
    let finish = () => {}
    let router: Router | undefined
    const open = action({
      id: 'open',
      say: 'Open',
      risk: 'safe',
      targets: () => ['Ana', 'Ben'].map(name => ({ id: name.toLowerCase(), say: name, value: name })),
      run: name => (name === 'Ana' ? new Promise<void>(done => (finish = done)) : void router!.back()),
    })
    const child = { id: 'people', view: () => list({ title: 'People', action: open }) }
    const go = action({ id: 'go', say: 'Go', risk: 'safe', run: () => router!.open(child) })
    const set = setUp({ id: 'home', actions: () => [go], view: () => text({ title: 'Home', body: '' }) })
    router = set.router
    await settle()
    set.fake.pick('Go')
    await settle()
    set.fake.tap()
    await settle()
    set.fake.down()
    await settle()
    set.fake.tap()
    await settle()
    finish()
    await settle()
    expect(outcomes(set.log)).toEqual([
      ['go', 'done'],
      ['open', 'done'],
      ['open', 'done'],
    ])
    set.life.end()
  })

  it('is done when it jumps away itself after the wearer went to a child and back', async () => {
    let finish = () => {}
    let router: Router | undefined
    const summary = { id: 'summary', view: () => text({ title: 'Summary', body: '' }) }
    const later = action({
      id: 'later',
      say: 'Later',
      risk: 'safe',
      run: async () => {
        await new Promise<void>(done => (finish = done))
        router!.jump(summary)
      },
    })
    const child = { id: 'child', view: () => text({ title: 'Child', body: '' }) }
    const deeper = action({ id: 'open', say: 'Deeper', risk: 'safe', run: () => router!.open(child) })
    const parent = { id: 'parent', actions: () => [later, deeper], view: () => text({ title: 'Parent', body: '' }) }
    const go = action({ id: 'go', say: 'Go', risk: 'safe', run: () => router!.open(parent) })
    const set = setUp({ id: 'home', actions: () => [go], view: () => text({ title: 'Home', body: '' }) })
    router = set.router
    await settle()
    set.fake.pick('Go')
    await settle()
    set.fake.pick('Later')
    await settle()
    set.fake.pick('Deeper')
    await settle()
    set.fake.double()
    await settle()
    finish()
    await settle()
    expect([router.current.id, outcomes(set.log)]).toEqual([
      'summary',
      [
        ['go', 'done'],
        ['open', 'done'],
        ['later', 'done'],
      ],
    ])
    set.life.end()
  })
})

describe('a confirmation of an action the app made by hand', () => {
  it('runs nothing when what it says changed by the tap', async () => {
    const life = new Lifetime()
    const fake = fakeBridge()
    let label = 'Preview'
    const ran: string[] = []
    const hand: Action = {
      id: 'hand',
      get say() {
        return label
      },
      risk: 'confirm',
      blocked: () => null,
      targets: () => null,
      run: async () => (ran.push(label), { done: true }),
    }
    const router = new Router({ home: { id: 'home', actions: () => [hand], view: () => text({ title: 'Home', body: '' }) } })
    new Shell(life, new Glasses(life, fake.bridge, { log: createLog({ version: '1', storage: null, preset: 'test' }) }), router)
    await settle()
    fake.pick('Preview')
    await settle()
    label = 'Archive'
    fake.tap()
    await settle()
    expect([ran, fake.overlay()]).toEqual([[], 'Not available here'])
    life.end()
  })
})

describe('a row that went while the question was up', () => {
  it.each([['made by action()'], ['made by hand']] as const)('is gone for an action %s: nothing runs and the log says gone', async how => {
    const life = new Lifetime()
    const fake = fakeBridge()
    const log = createLog({ version: '1', storage: null, preset: 'development', actions: ['tick'] })
    let rows = [{ id: 'milk', say: 'Milk', value: 'milk' }]
    const ran: string[] = []
    const made = action({ id: 'tick', say: 'Tick', risk: 'confirm', targets: () => rows, run: row => void ran.push(row) })
    const hand: Action = {
      id: 'tick',
      say: 'Tick',
      risk: 'confirm',
      blocked: () => null,
      targets: () => rows.map(({ id, say }) => ({ id, say, private: false })),
      run: async id => (rows.some(row => row.id === id) ? (ran.push(id!), { done: true }) : { done: false, why: 'gone' }),
    }
    const tick = how === 'made by hand' ? hand : made
    const router = new Router({ home: { id: 'list', actions: () => [tick], view: () => list({ title: 'List', action: tick }) } })
    new Shell(life, new Glasses(life, fake.bridge, { log }), router)
    await settle()
    fake.tap()
    await settle()
    rows = []
    fake.tap()
    await settle()
    expect([ran, fake.overlay(), of(log, 'app.action').map(e => e.d.outcome)]).toEqual([[], 'That is gone', ['gone']])
    life.end()
  })
})

describe('the name an action is logged by', () => {
  it('is the one it had when it started, whatever its id says by its end', async () => {
    const life = new Lifetime()
    const fake = fakeBridge()
    const log = createLog({ version: '1', storage: null, preset: 'development', actions: ['preview', 'archive'] })
    let name = 'preview'
    let finish = () => {}
    const hand: Action = {
      get id() {
        return name
      },
      say: 'Preview',
      risk: 'safe',
      blocked: () => null,
      targets: () => null,
      run: () => new Promise(done => (finish = () => done({ done: true }))),
    }
    const router = new Router({ home: { id: 'home', actions: () => [hand], view: () => text({ title: 'Home', body: '' }) } })
    new Shell(life, new Glasses(life, fake.bridge, { log }), router)
    await settle()
    fake.pick('Preview')
    await settle()
    name = 'archive'
    finish()
    await settle()
    expect(of(log, 'app.action').map(e => e.d.id)).toEqual(['preview'])
    life.end()
  })

  it('has no name when it had none as it started, whatever name its id takes by its end', async () => {
    const life = new Lifetime()
    const fake = fakeBridge()
    const log = createLog({ version: '1', storage: null, preset: 'development', actions: ['archive'] })
    let name = 'unlisted'
    let finish = () => {}
    const hand: Action = {
      get id() {
        return name
      },
      say: 'Later',
      risk: 'safe',
      blocked: () => null,
      targets: () => null,
      run: () => new Promise(done => (finish = () => done({ done: true }))),
    }
    const router = new Router({ home: { id: 'home', actions: () => [hand], view: () => text({ title: 'Home', body: '' }) } })
    new Shell(life, new Glasses(life, fake.bridge, { log }), router)
    await settle()
    fake.pick('Later')
    await settle()
    name = 'archive'
    finish()
    await settle()
    expect(of(log, 'app.action').map(e => e.d.id)).toEqual([undefined])
    life.end()
  })
})

describe('an action its screen called off', () => {
  it('is left when the screen it worked for ended its work, and the shell goes on', async () => {
    const life = new Lifetime()
    const fake = fakeBridge()
    const log = createLog({ version: '1', storage: null, preset: 'development', actions: ['go', 'fetch'] })
    let router: Router | undefined
    let screen: Lifetime | undefined
    const fetch = action({
      id: 'fetch',
      say: 'Fetch',
      risk: 'safe',
      run: () => screen!.guard(new Promise<void>(() => {})),
    })
    const child = {
      id: 'child',
      actions: () => [fetch],
      enter: (made: Lifetime) => void (screen = made),
      view: () => text({ title: 'Child', body: '' }),
    }
    const go = action({ id: 'go', say: 'Go', risk: 'safe', run: () => router!.open(child) })
    router = new Router({ home: { id: 'home', actions: () => [go], view: () => text({ title: 'Home', body: '' }) } })
    new Shell(life, new Glasses(life, fake.bridge, { log }), router)
    await settle()
    fake.pick('Go')
    await settle()
    fake.pick('Fetch')
    await settle()
    fake.double()
    await settle()
    expect(of(log, 'app.action').map(e => [e.d.id, e.d.outcome])).toEqual([
      ['go', 'done'],
      ['fetch', 'left'],
    ])
    life.end()
  })
})

describe('an action whose work was called off', () => {
  it("is left when its screen's own lifetime ended its work, also while the screen is still on the path", async () => {
    const life = new Lifetime()
    const fake = fakeBridge()
    const log = createLog({ version: '1', storage: null, preset: 'development', actions: ['fetch'] })
    let screen: Lifetime | undefined
    const fetch = action({ id: 'fetch', say: 'Fetch', risk: 'safe', run: () => screen!.guard(new Promise<void>(() => {})) })
    const router = new Router({
      home: { id: 'home', actions: () => [fetch], enter: made => void (screen = made), view: () => text({ title: 'Home', body: '' }) },
    })
    new Shell(life, new Glasses(life, fake.bridge, { log }), router)
    await settle()
    fake.pick('Fetch')
    await settle()
    screen!.end()
    await settle()
    expect(of(log, 'app.action').map(e => [e.d.id, e.d.outcome])).toEqual([['fetch', 'left']])
    life.end()
  })

  it('is cancelled when its own request ended while its screen stays', async () => {
    const life = new Lifetime()
    const fake = fakeBridge()
    const log = createLog({ version: '1', storage: null, preset: 'development', actions: ['fetch'] })
    const request = new Lifetime()
    const fetch = action({ id: 'fetch', say: 'Fetch', risk: 'safe', run: () => request.guard(new Promise<void>(() => {})) })
    const router = new Router({ home: { id: 'home', actions: () => [fetch], view: () => text({ title: 'Home', body: '' }) } })
    new Shell(life, new Glasses(life, fake.bridge, { log }), router)
    await settle()
    fake.pick('Fetch')
    await settle()
    request.end()
    await settle()
    expect(of(log, 'app.action').map(e => [e.d.id, e.d.outcome])).toEqual([['fetch', 'cancelled']])
    life.end()
  })
})

describe('the action to share, on the glasses', () => {
  it('says it is unavailable when sharing changed while it asked, and never turns it the other way', async () => {
    const life = new Lifetime()
    const fake = fakeBridge()
    const log = createLog({
      version: '1',
      storage: null,
      preset: 'development',
      share: { destination: 'relay', send: async () => 204 },
    })
    const glasses = new Glasses(life, fake.bridge, { log })
    const share = log.shareAction()
    const router = new Router({ home: { id: 'home', actions: () => [share], view: () => text({ title: 'Home', body: 'Notes' }) } })
    new Shell(life, glasses, router)
    await settle()
    fake.pick('Share logs')
    await settle()
    expect(fake.overlay()).toContain('Share logs?')
    await log.sharing(true)
    await settle()
    fake.tap()
    await settle()
    expect([log.shareStatus.on, fake.overlay()]).toEqual([true, 'Not available here'])
    fake.pick(fake.menuItems()[0].name)
    await settle()
    expect(fake.overlay()).toContain('Stop sharing logs?')
    fake.tap()
    await settle()
    expect(log.shareStatus.on).toBe(false)
    expect(of(log, 'app.action').map(e => [e.d.id, e.d.outcome])).toEqual([
      ['earshot.share', 'changed'],
      ['earshot.share', 'done'],
    ])
    life.end()
    log.end()
  })
})
