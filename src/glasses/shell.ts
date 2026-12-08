import {
  action,
  earshotAction,
  isEarshots,
  madeHere,
  reading,
  unless,
  UNREAD,
  type Action,
  type Outcome,
  type Risk,
  type TargetInfo,
  type Told,
  type Unless,
} from '../action.js'
import { joinPcm, levelOf, problemWith, QUIET, secondsOf, type Audio, type Sound } from '../audio.js'
import { Lifetime, LifetimeEnded, type Timer } from '../lifetime.js'
import { ITEM_LIMIT } from '../context.js'
import {
  LEFT,
  matchWords,
  navigator,
  NOTE,
  SAME,
  WROTE,
  type Agent,
  type Meant,
  type NavigatorModel,
  type Pick,
  type Verdict,
} from '../navigator.js'
import type { Rolling } from '../rolling.js'
import { showingsOf, type Router, type Screen } from '../router.js'
import { SayError } from '../say.js'
import { serve } from '../serve.js'
import { list, type Bound, type View } from '../view.js'
import type { Box, Picture } from './frame.js'
import { after, copied, Frames, type Aims, type Gesture, type Read } from './frames.js'
import { coverOf, logOf, OVERLAY, plainFrame, progressOf, WHOLE, type Glasses } from './glasses.js'
import { actionNameOf, failureOf, type Scrubbed } from '../log.js'
import type { GlassesLog } from './glassesLog.js'
import type { HoldSource, Input } from './input.js'
import { BODY, layoutList, layoutText, type LaidText, type TextState } from './layout.js'
import { MAX_MENU_ITEMS } from './limits.js'
import { HOLD, type Held } from './mic.js'

type Acted = 'done' | 'failed' | 'blocked' | 'gone' | 'unknown' | 'changed' | 'left' | 'cancelled' | 'target'

export interface ShellWords {
  gone: string
  failed: string
  confirm: string
  unavailable: string
  more: string
  listening: string
  thinking: string
  noVoice: string
  noMic: string
  missed: string
  noMatch: string
  slow: string
  voiceFailed: string
  which: string
  scrollUp: string
  scrollDown: string
  moveUp: string
  moveDown: string
  choose: string
  selected: string
  swipe: string
}

export interface VoiceOptions {
  transcribe: (audio: Audio, life: Lifetime) => Promise<string | null>
  model?: NavigatorModel
  agents?: Agent[]
  otherwise?: string
  instead?: string
  rolling?: Rolling
  timeoutMs?: number
  maxHoldMs?: number
  onListen?: () => void
}

export interface ShellOptions {
  noticeMs?: number
  words?: Partial<ShellWords>
  voice?: VoiceOptions
}

const WORDS: ShellWords = {
  gone: 'That is gone',
  failed: 'That did not work',
  confirm: 'Tap to confirm',
  unavailable: 'Not available here',
  more: 'More…',
  listening: 'Listening',
  thinking: '…',
  noVoice: 'Voice is not set up',
  noMic: 'The microphone did not open',
  missed: "Didn't catch that",
  noMatch: 'No match',
  slow: 'No answer in time',
  voiceFailed: 'Voice did not work',
  which: 'Which one?',
  scrollUp: 'Scroll up',
  scrollDown: 'Scroll down',
  moveUp: 'Move up',
  moveDown: 'Move down',
  choose: 'Choose this one',
  selected: 'Selected',
  swipe: 'Swipe',
}
const NOTICE_MS = 3_000
const HEARD_MS = 1_500
const VOICE_TIMEOUT_MS = 45_000
const MAX_HOLD_MS = 60_000
const LONGEST_HOLD_MS = 86_400_000
const METER_BARS = 8
const METER_MS = 300
const SCROLL_LINES = 2
const SCREENFUL = 8
const MORE = 'earshot.more'
const UP = 'earshot.up'
const DOWN = 'earshot.down'
const CHOOSE = 'earshot.choose'
const INSTEAD = 'instead'
const TURN_END = 'end of a voice turn'
const TURN_SET = 'settings of a voice turn'
const BACK = 'back'

const boundTo = (bound: Bound): { action: Action; target?: string } => ('action' in bound ? bound : { action: bound })

interface Place {
  cursor: number
  top: number
  away?: boolean
}

type Rows = (action: string, target?: string) => boolean

interface Recording {
  chunks: Uint8Array[]
  showing: object | undefined
  source: HoldSource
  covered: boolean
  longest: number
  endsAt: number
  hear: (sound: Sound) => void
  noted: () => Noted | undefined
  note: (text: string) => void
  end: (keepMic?: boolean) => void
}

interface Drawn {
  frame: number
  screen: Screen
  showing: object
  view: View
  targets: readonly TargetInfo[]
  folded: readonly Action[]
  scrolls: boolean
  kind: View['kind']
  row?: string
}

const GESTURES: readonly Gesture[] = ['tap', 'up', 'down']

const tied = (bound: Bound): { action: Action; target?: string } => {
  const { action, target } = boundTo(bound)
  return target === undefined ? { action } : { action, target }
}

const aimOf = (kind: View['kind'], action: string, target?: string): string => JSON.stringify([kind, action, target ?? null])

type Meanings = (candidate?: Pick) => Meant | undefined

interface Named {
  action?: string
  target?: string
}

const twice = (same: () => boolean): boolean => same() && same()

interface Noted {
  text: string
  gone: number
}

interface Answer {
  kind: Verdict['kind']
  meant: Meanings
  says: () => string | undefined
  now: () => Verdict['kind']
  holds: (kind: Verdict['kind']) => Verdict
}

const NONE: Answer = { kind: 'none', meant: () => undefined, says: () => undefined, now: () => 'none', holds: () => ({ kind: 'none' }) }

const replyOf = (given: Verdict): { kind: 'handled'; say?: string } => {
  const { say } = given as { say?: string }
  return say === undefined ? { kind: 'handled' } : { kind: 'handled', say }
}

function once(given: Verdict, mine: () => boolean, meant: Meanings): Answer {
  const { kind } = given
  if (!mine()) throw new LifetimeEnded()
  let said: { kind: 'handled'; say?: string } | undefined
  const answer: Answer = {
    kind,
    meant,
    says: () => {
      answer.kind = given.kind
      if (!mine()) return undefined
      said = answer.kind === 'handled' ? replyOf(given) : undefined
      return said?.say
    },
    now: () => given.kind,
    holds: now => {
      const stands = asItStands(given, now)
      return said && stands.kind === 'handled' && stands.say === undefined ? said : stands
    },
  }
  return answer
}

function asItStands(given: Verdict, kind: Verdict['kind']): Verdict {
  if (kind === 'handled') return replyOf(given)
  if (kind === 'sure') {
    const { action, target } = given as { action: string; target?: string }
    return target === undefined ? { kind, action } : { kind, action, target }
  }
  if (kind === 'unsure') {
    const unsure = given as { candidates: Pick[] }
    return {
      kind,
      get candidates() {
        return unsure.candidates
      },
    }
  }
  return { kind }
}

const sameText = (one: Read['view'], other: Read['view']) => one.title === other.title && one.body === other.body && one.end === other.end

export class Shell {
  readonly #life: Lifetime
  readonly #glasses: Glasses
  readonly #router: Router
  readonly #words: ShellWords
  readonly #noticeMs: number
  readonly #voice: VoiceOptions | undefined
  readonly #places = new WeakMap<object, Place>()
  readonly #own = new WeakMap<Screen, Rows>()
  readonly #items = new Map<string, number>()
  #drawn: Drawn | null = null
  #asking: { yes: () => void; no?: () => void } | null = null
  #overlaid = false
  readonly #doubts = new Map<HoldSource, { timer: Timer; until: number }>()
  readonly #crossed = new Set<HoldSource>()
  #ofTurn = false
  #over: string | null = null
  #slow: Timer | undefined
  readonly #logged: GlassesLog | undefined
  #fading: Timer | undefined
  #recording: Recording | null = null
  readonly #down = new Map<HoldSource, Timer>()
  readonly #spent = new Set<HoldSource>()
  #held: Held | null = null
  #turn = 0
  #said = false
  #deciding: Lifetime | null = null
  #decidingOn: object | null = null
  #shutting: (() => void) | undefined
  #owed: Noted | undefined
  #shows = 0
  #inputs = 0
  #asks = 0
  #handed = false
  readonly #frames: Frames
  #pending: number[] = []
  #moves = 0
  readonly #pickers = new WeakSet<Action>()
  #draws = 0

  constructor(parent: Lifetime, glasses: Glasses, router: Router, options: ShellOptions = {}) {
    this.#life = parent.child()
    this.#glasses = glasses
    this.#logged = logOf(glasses)
    const sent = progressOf(glasses)
    this.#frames = new Frames({
      get shown() {
        return sent.shown
      },
      get menu() {
        return sent.menu
      },
      get sending() {
        return sent.sending
      },
      get text() {
        return sent.has(BODY)
      },
    })
    this.#life.own(sent.onChange(() => this.#frames.forget()))
    this.#life.own(() => this.#frames.end())
    this.#life.own(
      showingsOf(router).onLeave(lost => {
        this.#moves++
        const { onPath, current } = showingsOf(router)
        this.#frames.left(onPath)
        const spoken = this.#recording?.showing ?? (this.#handed ? undefined : this.#decidingOn)
        const closed = lost || (current !== undefined && !onPath(current))
        try {
          if (closed || (spoken !== undefined && spoken !== null && !onPath(spoken))) this.#callOff(true, false)
          else if (this.#deciding) this.#takeDown()
        } finally {
          if (closed) progressOf(this.#glasses).drop(this.#pending)
        }
      }),
    )
    this.#router = router
    this.#words = { ...WORDS, ...options.words }
    this.#noticeMs = options.noticeMs ?? NOTICE_MS
    this.#voice = options.voice
    this.#life.own(glasses.onInput(input => this.#input(input)))
    this.#life.own(() => {
      this.#recording?.end()
      this.#letGo()
      progressOf(this.#glasses).drop(this.#pending)
      if (this.#overlaid) this.#glasses.overlay(null)
    })
    this.#life.own(
      showingsOf(router).onMove(() => {
        this.#moves++
        this.#shutting?.()
        const spoken = this.#recording?.showing ?? (this.#handed ? undefined : this.#decidingOn)
        try {
          if (spoken !== undefined && spoken !== null && spoken !== showingsOf(router).current) this.#callOff(true)
        } finally {
          if (this.#asking) this.#clear()
          else if (this.#deciding) this.#takeDown()
          const owed = this.#owed
          this.#owed = undefined
          this.#carry(owed)
        }
      }),
    )
    this.#life.own(router.onChange(() => this.redraw()))
    this.redraw()
  }

  get busy(): boolean {
    return this.#recording !== null || this.#deciding !== null
  }

  redraw(): void {
    this.#draw()
  }

  #draw(read?: { view: Read['view']; laid: (state: TextState) => LaidText }): void {
    this.#asks++
    try {
      this.#paint(read)
    } finally {
      this.#asks--
    }
  }

  #paint(read?: { view: Read['view']; laid: (state: TextState) => LaidText }): void {
    if (this.#life.ended) return
    const showings = showingsOf(this.#router)
    const showing = showings.current
    if (showing === undefined) return
    const asked = ++this.#draws
    const stale = () => this.#life.ended || asked !== this.#draws || showings.current !== showing || !showings.onPath(showing)
    const screen = this.#router.current
    const actions = this.#router.actions()
    const view = screen.view?.() ?? list({ action: this.#chooser(actions) })
    if (stale()) return
    const place = this.#places.get(showing) ?? { cursor: 0, top: 0 }
    let reached: Partial<Place> = {}
    let boxes: Box[]
    let pictures: Picture[] = []
    let scrolls = false
    let last = 0
    let kept: View = view
    let drew: Read | null = null
    let targets: readonly TargetInfo[] = []
    const listed = view.kind === 'list' ? view.action : undefined
    if (view.kind === 'list') {
      targets = listed?.targets() ?? []
      const laid = layoutList(view, targets, place)
      reached = laid.state
      boxes = laid.boxes
    } else if (view.kind === 'text') {
      const words = copied(view)
      const laid = (read && sameText(read.view, words) ? read.laid : layoutText(words))(place)
      reached = laid.state
      kept = words
      scrolls = laid.scrolls
      drew = { view: words, state: { ...(place.away === undefined ? {} : { away: place.away }), ...laid.state } }
      last = laid.last
      boxes = laid.boxes
    } else {
      const asked = plainFrame({ boxes: view.boxes, pictures: view.pictures ?? [] })
      boxes = asked.boxes
      pictures = asked.pictures ?? []
    }
    const on = view.kind === 'boxes' ? view.on : undefined
    const ties = GESTURES.flatMap(gesture => {
      const bound = on?.[gesture]
      return bound ? [{ gesture, ...tied(bound) }] : []
    })
    const byGesture = new Set(listed ? [listed.id] : ties.map(tie => tie.action.id))
    const offered = !screen.view || this.#own.has(screen) ? [] : actions.filter(a => !byGesture.has(a.id))
    const fold = offered.length > MAX_MENU_ITEMS
    const shown = fold ? offered.slice(0, MAX_MENU_ITEMS - 1) : offered
    const menu = shown.map(a => ({ id: this.#item(a.id), name: a.say }))
    if (fold) menu.push({ id: this.#item(MORE), name: this.#words.more })
    const row = targets[reached.cursor ?? place.cursor]?.id
    const { kind } = view
    const aims: Aims = listed
      ? row === undefined
        ? {}
        : { tap: aimOf(kind, listed.id, row) }
      : Object.fromEntries(ties.map(({ gesture, action, target }) => [gesture, aimOf(kind, action.id, target)]))
    if (stale()) return
    this.#places.set(showing, Object.assign(place, reached))
    if (drew) this.#frames.drawing(showing, drew.view, last)
    if (this.#logged) this.#logged.depth = this.#router.depth
    const frame = this.#glasses.draw({ boxes, pictures, menu })
    this.#pending = [...this.#pending.filter(asked => asked === progressOf(this.#glasses).sending || asked > frame), frame]
    if (this.#life.ended || !showings.onPath(showing)) return progressOf(this.#glasses).drop([frame])
    if (!this.#drawn || frame > this.#drawn.frame)
      this.#drawn = {
        frame,
        screen,
        showing,
        view: kept,
        targets,
        folded: fold ? offered.slice(MAX_MENU_ITEMS - 1) : [],
        scrolls,
        kind,
        ...(row === undefined ? {} : { row }),
      }
    this.#frames.asked(frame, showing, drew, kind, aims)
  }

  #scroll(drawn: Drawn, place: TextState, by: 'swipe' | 'screenful', up: boolean): void {
    const showing = showingsOf(this.#router).current
    const read = showingsOf(this.#router).onPath(showing) ? this.#frames.read(showing) : null
    if (!read) return
    const { view, state, since } = read
    const text = layoutText(view)
    const from = text({ ...state })
    const stride = from.stride(by === 'swipe' ? SCROLL_LINES : SCREENFUL)
    const top = from.at + (up ? -stride.up : stride.down)
    const to = text(view.end && !up && from.atEnd ? { top: 0, away: false } : { top, away: true })
    const ends = drawn.view.kind === 'text' && drawn.view.end === true
    const swiped = { ...(ends ? { away: true } : state.away === undefined ? {} : { away: state.away }), ...to.state }
    Object.assign(place, after(since, swiped))
    this.#frames.swiping(showing, { view, state: swiped }, since)
    this.#draw({ view, laid: text })
  }

  #onShow(drawn: Drawn): Aims | undefined {
    const seen = this.#frames.whole
    return seen !== undefined && this.#glasses[WHOLE] && seen.showing === drawn.showing ? seen.aims : undefined
  }

  #bound(view: View): Action[] {
    if (view.kind !== 'boxes' || !view.on) return []
    return [view.on.tap, view.on.up, view.on.down].flatMap(bound => (bound ? [boundTo(bound).action] : []))
  }

  #reachable(): Action[] {
    const drawn = this.#drawn
    const showing = showingsOf(this.#router).current
    const place = showing && this.#places.get(showing)
    const actions = [...this.#router.actions()]
    if (!drawn || drawn.showing !== showing || !place) return actions
    const { view } = drawn
    const move = (id: string, say: string, by: number, field: 'cursor' | 'top') =>
      earshotAction({
        id,
        say,
        risk: 'safe',
        run: () => {
          place[field] += by
          this.redraw()
        },
      })
    const own =
      view.kind === 'boxes'
        ? this.#bound(view)
        : view.kind === 'text'
          ? drawn.scrolls
            ? [
                earshotAction({
                  id: UP,
                  say: this.#words.scrollUp,
                  risk: 'safe',
                  run: () => this.#scroll(drawn, place, 'screenful', true),
                }),
                earshotAction({
                  id: DOWN,
                  say: this.#words.scrollDown,
                  risk: 'safe',
                  run: () => this.#scroll(drawn, place, 'screenful', false),
                }),
              ]
            : []
          : drawn.targets.length === 0
            ? []
            : [
                move(UP, this.#words.moveUp, -1, 'cursor'),
                move(DOWN, this.#words.moveDown, 1, 'cursor'),
                Object.assign(
                  earshotAction({
                    id: CHOOSE,
                    say: this.#words.choose,
                    risk: 'safe',
                    run: () => {
                      const said = this.#said
                      void this.#choose(drawn, this.#row(drawn, place), said)
                    },
                  }),
                  {
                    [SAME]: () => {
                      const under = drawn.targets[place.cursor]
                      if (!under) return undefined
                      const listed = view.action
                      const name = listed.id
                      const told = (over: () => boolean) => {
                        const read = <T>(of: () => T) => (over() ? UNREAD : reading(of))
                        const say = read(() => under.say)
                        const label = read(() => listed.say)
                        const hint = read(() => listed.hint)
                        const own = read(() => under.risk)
                        const risk = own === undefined ? read(() => listed.risk) : own
                        const kept = read(() => under.private)
                        return { private: kept, say, label, hint, risk }
                      }
                      const after = (first: boolean) => (first ? 'kept' : this.#rowNow(under.id, name))
                      return { listed, action: name, target: under.id, row: under, told, after }
                    },
                  },
                ),
              ]
    const taken = new Set(actions.map(a => a.id))
    return [...actions, ...own.filter(a => !taken.has(a.id) && (taken.add(a.id), true))]
  }

  #row(drawn: Drawn, place: Place, still = () => true): { action: Action; target: string } | undefined {
    const under = drawn.targets[place.cursor]
    const { view } = drawn
    if (!under || view.kind !== 'list' || !still()) return undefined
    const action = view.action
    return still() ? { action, target: under.id } : undefined
  }

  #choose(
    drawn: Drawn,
    row: { action: Action; target: string } | undefined,
    said = false,
    pass?: () => void,
    asTold?: Told,
  ): Promise<void> | undefined {
    if (!row) return undefined
    if (this.#own.has(drawn.screen) && !this.#shut()) return undefined
    const on = this.#drawn
    return this.#start(row.action, row.target, said, pass, asTold && ((risk, now) => asTold(risk, now) && on === this.#drawn))
  }

  notice(text: string): void {
    if (this.#recording) return this.#recording.note(text)
    this.#show(text, this.#noticeMs)
  }

  #show(text: string, ms?: number, ofTurn = false): void {
    this.#fading?.cancel()
    this.#fading = ms === undefined ? undefined : this.#life.timeout(() => this.#clear(progressOf(this.#glasses).card() === this.#over), ms)
    this.#shows++
    this.#owed = undefined
    this.#asking = null
    this.#overlaid = true
    this.#ofTurn = ofTurn
    this.#over = text
    this.#glasses.overlay(text)
  }

  #clear(mine = true): void {
    this.#fading?.cancel()
    this.#fading = undefined
    this.#asking = null
    this.#overlaid = false
    this.#ofTurn = false
    this.#over = null
    if (mine) this.#glasses.overlay(null)
  }

  #item(id: string): number {
    const known = this.#items.get(id)
    if (known !== undefined) return known
    const next = this.#items.size + 1
    this.#items.set(id, next)
    return next
  }

  #chooser(actions: readonly Action[]): Action {
    return this.#picker({
      id: 'earshot.actions',
      say: this.#words.more,
      risk: 'safe',
      targets: () => actions.map(a => ({ id: a.id, say: a.say, value: a })),
      run: chosen => this.#start(chosen, undefined, this.#said),
    })
  }

  #picker<T>(spec: Parameters<typeof action<T>>[0]): Action {
    const made = action(spec)
    this.#pickers.add(made)
    return made
  }

  #shut(): boolean {
    const turn = this.#turn
    let settled = -1
    this.#shutting = () => {
      this.#shutting = undefined
      settled = this.#moves
    }
    try {
      this.#router.back()
    } finally {
      this.#shutting = undefined
    }
    return settled === this.#moves && turn === this.#turn
  }

  #openOwn(screen: Screen, rows: Rows): void {
    this.#own.set(screen, rows)
    this.#router.open(screen)
  }

  #input(input: Input): void {
    if (this.#life.ended) return
    this.#inputs++
    if (input.kind === 'foreground') {
      if (coverOf(this.#glasses) === 'away') return
      for (const pad of this.#down.keys()) this.#crossed.add(pad)
      const recording = this.#recording
      if (recording) {
        recording.covered = true
        if (recording.source !== 'unknown') this.#doubt(recording.source, recording.longest)
      }
      return
    }
    if (input.kind === 'background' && coverOf(this.#glasses) === 'covered') {
      const recording = this.#recording
      if (!recording || (recording.covered && recording.source === 'unknown')) {
        this.#letGo()
        return recording ? this.#callOff() : undefined
      }
      for (const pad of this.#down.keys()) this.#crossed.add(pad)
      if (this.#late(recording)) {
        this.#letGo()
        return this.#callOff()
      }
      if (recording.covered) this.#held?.want(true, () => !this.#late(recording))
      return
    }
    if (input.kind === 'background' || input.kind === 'exit') {
      this.#letGo()
      return this.#recording || this.#deciding ? this.#callOff() : undefined
    }
    if (input.kind === 'release') return this.#release(input.source)
    const recording = this.#recording
    if (input.kind === 'hold') {
      const again = this.#down.has(input.source) && !this.#crossed.has(input.source) && !this.#covered()
      if (again) return this.#hold(input.source)
      return this.#press(input.source)
    }
    if (recording?.covered) {
      this.#callOff()
      if (input.kind !== 'menu') return
    }
    if (this.#covered() && input.kind !== 'menu') return
    if (this.#recording || this.#deciding) {
      if (!this.#recording || input.kind === 'double') this.#callOff()
      return
    }
    const asking = this.#asking
    const onShow = this.#glasses[OVERLAY]
    const aimed = input.kind === 'tap' || input.kind === 'up' || input.kind === 'down'
    if (asking && aimed && onShow !== this.#over) return
    const covered = this.#overlaid || onShow !== null
    if (this.#overlaid) this.#clear()
    if (asking) return input.kind === 'tap' ? asking.yes() : input.kind === 'up' || input.kind === 'down' ? asking.no?.() : undefined
    if (input.kind === 'double') {
      if (!this.#router.back()) void this.#glasses.leave()
      return
    }
    if (input.kind === 'menu') return this.#picked(input.item)
    if (covered) return
    const drawn = this.#drawn
    const showing = showingsOf(this.#router).current
    const place = showing && this.#places.get(showing)
    if (!drawn || drawn.showing !== showing || !place || !showingsOf(this.#router).onPath(showing)) return
    const moves = this.#moves
    const still = () => moves === this.#moves && drawn === this.#drawn
    if (drawn.kind === 'boxes') {
      const shown = this.#onShow(drawn)?.[input.kind]
      if (this.#asks > 0 || shown === undefined || this.#frames.newest?.aims[input.kind] !== shown) return
      const { view } = drawn
      if (view.kind !== 'boxes' || !still()) return
      const { on } = view
      if (!still()) return
      const bound = on?.[input.kind]
      if (!bound || !still()) return
      const tie = boundTo(bound)
      const chosen = tie.action
      if (!still()) return
      const { target } = tie
      if (!still()) return
      return void this.#start(chosen, target)
    }
    const seen = this.#frames.words
    if (drawn.kind === 'text' && (seen?.kind !== 'text' || seen.showing !== showing)) return
    const step = input.kind === 'up' ? -1 : 1
    if (drawn.kind === 'text') {
      if (input.kind !== 'tap') return this.#scroll(drawn, place, 'swipe', step < 0)
    } else if (input.kind !== 'tap') place.cursor += step
    else {
      const shown = this.#onShow(drawn)?.tap
      if (this.#asks > 0 || shown === undefined || this.#frames.newest?.aims.tap !== shown) return
      const row = this.#row(drawn, place, still)
      return row && still() && row.target === drawn.row ? void this.#choose(drawn, row) : undefined
    }
    this.redraw()
  }

  #takeDown(): void {
    if (this.#ofTurn) this.#clear(progressOf(this.#glasses).card() === this.#over)
  }

  #callOff(moved = false, carry = moved): void {
    this.#turn++
    this.#slow?.cancel()
    const deciding = this.#deciding
    this.#deciding = null
    this.#decidingOn = null
    this.#handed = false
    serve(() => deciding?.end(), TURN_END)
    const noted = moved ? this.#recording?.noted() : undefined
    const shows = this.#shows
    if (this.#recording) this.#logged?.log.add('voice.hold', { outcome: moved ? 'left' : 'calledOff' })
    try {
      this.#recording?.end()
    } finally {
      if (shows === this.#shows) {
        if (moved ? this.#ofTurn || this.#asking : this.#overlaid) this.#clear(!moved || progressOf(this.#glasses).card() === this.#over)
        if (carry) this.#carry(noted)
        else this.#owed = noted
      }
    }
  }

  #carry(noted: Noted | undefined): void {
    const ms = noted ? noted.gone - Date.now() : 0
    if (noted && ms > 0 && progressOf(this.#glasses).card() === this.#over) this.#show(noted.text, ms)
  }

  #late(recording: Recording): boolean {
    return recording.covered && performance.now() >= recording.endsAt
  }

  #covered(): boolean {
    return coverOf(this.#glasses) === 'covered'
  }

  #letGo(): void {
    for (const lost of this.#down.values()) lost.cancel()
    this.#down.clear()
    this.#spent.clear()
    this.#held?.letGo()
    this.#held = null
    for (const doubt of this.#doubts.values()) doubt.timer.cancel()
    this.#doubts.clear()
    this.#crossed.clear()
  }

  #doubt(pad: HoldSource, longest: number): void {
    this.#doubts.get(pad)?.timer.cancel()
    const timer = this.#life.timeout(() => {
      this.#doubts.delete(pad)
      if (this.#recording?.source !== pad && this.#down.has(pad)) this.#lift(pad)
    }, 2 * longest)
    this.#doubts.set(pad, { timer, until: performance.now() + 2 * longest })
  }

  #undoubt(pad: HoldSource): void {
    this.#doubts.get(pad)?.timer.cancel()
    this.#doubts.delete(pad)
  }

  #inDoubt(pad: HoldSource | undefined): boolean {
    const doubt = pad === undefined ? undefined : this.#doubts.get(pad)
    return doubt !== undefined && performance.now() < doubt.until
  }

  #press(source: HoldSource): void {
    const recording = this.#recording
    this.#crossed.delete(source)
    this.#spent.delete(source)
    this.#undoubt(source)
    if (!recording?.covered) return this.#hold(source)
    this.#logged?.log.add('voice.hold', { outcome: 'calledOff' })
    recording.end(true)
    this.#callOff()
    this.#hold(source)
    if (!this.#recording) this.#held?.want(false)
  }

  #padOf(source: HoldSource): HoldSource | undefined {
    return this.#down.has(source) ? source : this.#down.has('unknown') ? 'unknown' : undefined
  }

  #lift(touchpad: HoldSource): void {
    this.#down.get(touchpad)?.cancel()
    this.#down.delete(touchpad)
    this.#spent.delete(touchpad)
    this.#undoubt(touchpad)
    this.#crossed.delete(touchpad)
    if (this.#down.size === 0) this.#letGo()
  }

  #lost(touchpad: HoldSource): void {
    const recording = this.#recording
    if (!this.#inDoubt(touchpad)) this.#lift(touchpad)
    if (recording?.source === touchpad && !recording.covered) this.#finish()
  }

  #pressed(source: HoldSource, longest: number): void {
    this.#down.get(source)?.cancel()
    this.#down.set(
      source,
      this.#life.timeout(() => this.#lost(source), 2 * longest),
    )
  }

  #hold(source: HoldSource): void {
    const moves = this.#moves
    const showings = showingsOf(this.#router)
    const showing = showings.current
    const voice = this.#voice
    const longest = Math.min(voice?.maxHoldMs ?? MAX_HOLD_MS, LONGEST_HOLD_MS)
    if (this.#life.ended) return
    this.#pressed(source, longest)
    const refused = () => {
      if (!this.#recording) return
      this.#recording.end()
      this.#logged?.log.add('voice.hold', { outcome: 'noMic' })
      this.notice(this.#words.noMic)
    }
    this.#held ??= this.#glasses[HOLD](sound => this.#recording?.hear(sound), refused)
    if (this.#spent.has(source)) return
    if (moves !== this.#moves) return void this.#spent.add(source)
    if (!showings.onPath(showing)) return
    if (!voice) {
      if (!this.#recording) this.#callOff()
      this.#logged?.log.add('voice.hold', { outcome: 'noVoice' })
      return this.notice(this.#words.noVoice)
    }
    if (this.#recording) return void this.#spent.add(source)
    this.#callOff()
    if (moves !== this.#moves) return void this.#spent.add(source)
    const chunks: Uint8Array[] = []
    const bars = Array<string>(METER_BARS).fill(QUIET)
    let noted: string | undefined
    let gone = 0
    let fading: Timer | undefined
    const listening = () =>
      this.#show(`${this.#words.listening} ${bars.join('')}${noted === undefined ? '' : `\n${noted}`}`, undefined, true)
    let meter: Timer | undefined
    const limit = this.#life.timeout(() => (recording.covered ? this.#callOff() : this.#finish()), longest)
    const recording = {
      chunks,
      showing,
      source,
      covered: this.#covered(),
      longest,
      endsAt: performance.now() + longest,
      noted: () => (noted === undefined ? undefined : { text: noted, gone }),
      note: (text: string) => {
        fading?.cancel()
        noted = text
        gone = Date.now() + this.#noticeMs
        fading = this.#life.timeout(() => {
          noted = undefined
          listening()
        }, this.#noticeMs)
        listening()
      },
      hear: ({ pcm }: Sound) => {
        chunks.push(pcm)
        bars.push(levelOf(pcm))
        bars.shift()
        meter ??= this.#life.timeout(() => {
          meter = undefined
          listening()
        }, METER_MS)
      },
      end: (keepMic = false) => {
        limit.cancel()
        meter?.cancel()
        fading?.cancel()
        if (this.#recording !== recording) return
        this.#recording = null
        if (!keepMic) this.#held?.want(false)
      },
    }
    this.#recording = recording
    if (this.#covered() && source !== 'unknown') this.#doubt(source, longest)
    this.#spent.add(source)
    this.#held.want(true, () => !this.#late(recording))
    listening()
    voice.onListen?.()
  }

  #release(source: HoldSource): void {
    const recording = this.#recording
    const touchpad = this.#padOf(source)
    const named = source !== 'unknown' && touchpad === source
    const unsure = source === 'unknown' && [...this.#doubts.keys()].some(pad => pad !== touchpad && this.#inDoubt(pad))
    const late = recording !== null && this.#late(recording)
    const send = recording !== null && touchpad === recording.source && (!recording.covered || named) && !unsure && !late
    if (recording && (recording.covered || unsure) && !send) this.#callOff()
    if (recording && unsure) this.#crossed.add(recording.source)
    if (touchpad === undefined || unsure) return
    const under = recording?.covered === true || this.#covered()
    if ((touchpad !== source && (under || this.#crossed.has(touchpad))) || (!named && under)) return
    if (named || !this.#inDoubt(touchpad)) this.#lift(touchpad)
    if (send) this.#finish()
  }

  #finish(): void {
    const recording = this.#recording
    const voice = this.#voice
    if (!recording || !voice) return
    recording.end()
    const pcm = joinPcm(recording.chunks)
    const seconds = secondsOf(pcm)
    const log = this.#logged?.log
    if (showingsOf(this.#router).current !== recording.showing || !showingsOf(this.#router).onPath(recording.showing)) {
      log?.add('voice.hold', { outcome: 'left', seconds })
      return this.#clear()
    }
    const problem = problemWith(pcm)
    log?.add('voice.hold', { outcome: problem ?? 'recorded', seconds })
    if (problem) return this.notice(this.#words.missed)
    void this.#decide(voice, { pcm, seconds })
  }

  async #decide(voice: VoiceOptions, audio: Audio, passed?: string): Promise<void> {
    const told = { stt: false }
    const turn = ++this.#turn
    const moves = this.#moves
    const showing = showingsOf(this.#router).current
    const life = new Lifetime()
    life.own(this.#life.own(() => serve(() => life.end(), TURN_END)))
    const mine = () => turn === this.#turn && !this.#life.ended
    const moved = () => moves !== this.#moves
    const spare = () => this.#takeDown()
    const finish = (then: () => void, elsewhere: () => void = spare) => {
      if (!mine()) return
      slow.cancel()
      serve(() => life.end(), TURN_END)
      if (!mine()) return
      this.#deciding = null
      this.#decidingOn = null
      if (moved()) elsewhere()
      else then()
    }
    this.#deciding = life
    this.#decidingOn = showing ?? null
    let slow: Timer = { cancel: () => {} }
    let patience: number | undefined
    serve(() => void (patience = voice.timeoutMs ?? VOICE_TIMEOUT_MS), TURN_SET)
    if (patience === undefined) return finish(() => this.notice(this.#words.voiceFailed))
    slow = this.#slow = this.#life.timeout(() => {
      if (!mine()) return
      this.#logged?.log.add('voice.slow', { ms: patience ?? 0 })
      const over = (say: () => void) => () => {
        this.#turn++
        say()
      }
      finish(
        over(() => this.notice(this.#words.slow)),
        over(spare),
      )
    }, patience)
    if (!mine()) return slow.cancel()
    if (passed === undefined) this.#show(this.#words.thinking, undefined, true)
    try {
      const transcribe = passed === undefined ? voice.transcribe : undefined
      if (!mine() || moved()) return finish(() => {})
      const transcript = transcribe
        ? await this.#transcribe(() => Reflect.apply(transcribe, voice, [audio, life]), audio.seconds, mine, told)
        : (passed ?? null)
      const words = transcript?.trim() ?? ''
      if (!mine() || moved()) return finish(() => {})
      if (transcript !== null && !words) return finish(() => this.notice(this.#words.missed))
      const heard = words ? `"${words}"` : this.#words.thinking
      if (!moved()) this.#show(heard, undefined, true)
      const { answer, more } = await this.#ask(voice, { words, audio, life }, passed === undefined && transcript !== null, moved, mine)
      const done = mine() ? answer.says() : undefined
      const here = () => showingsOf(this.#router).current === showing
      const tell = (say: string | undefined) => (say === undefined ? spare() : this.notice(say))
      const gone = () => tell(done)
      const elsewhere = () => {
        if (!here()) return gone()
        const since = this.#moves
        const back = () => since === this.#moves
        const now = answer.now()
        if (!mine()) return
        if (!back()) return gone()
        const say = now === 'handled' ? (answer.holds(now) as { say?: string }).say : undefined
        if (!mine()) return
        if (!back()) return gone()
        tell(say)
        if (now === 'handled') this.redraw()
      }
      finish(() => {
        const now = answer.now()
        if (!mine()) return
        if (moved()) return gone()
        if (transcript === null && (now === 'none' || now === 'notMine')) return this.notice(this.#words.missed)
        if (words) this.#show(heard, HEARD_MS, true)
        else this.#clear()
        const verdict = answer.holds(now)
        if (!mine()) return
        if (moved()) return gone()
        this.#act(verdict, more ? () => void this.#decide(voice, audio, words) : undefined, answer.meant)
      }, elsewhere)
    } catch (error) {
      finish(() => {
        if (error instanceof LifetimeEnded) return this.#clear()
        if (!told.stt) this.#logged?.log.add('voice.failed', { ...failureOf(error) })
        if (!(error instanceof SayError)) console.error(error)
        this.notice(error instanceof SayError ? error.say : this.#words.voiceFailed)
      })
    }
  }

  async #transcribe(
    run: () => Promise<string | null>,
    seconds: number,
    mine: () => boolean,
    told: { stt: boolean },
  ): Promise<string | null> {
    const log = this.#logged?.log
    const started = Date.now()
    try {
      const transcript = await run()
      if (mine()) log?.add('voice.stt', { outcome: transcript?.trim() ? 'heard' : 'empty', seconds, ms: Date.now() - started })
      return transcript
    } catch (error) {
      if (!(error instanceof LifetimeEnded) && mine()) {
        log?.add('voice.stt', { outcome: 'failed', seconds, ms: Date.now() - started, ...failureOf(error) })
        told.stt = true
      }
      throw error
    }
  }

  #selected(now = false): string {
    const drawn = this.#drawn
    const showing = showingsOf(this.#router).current
    const under = drawn && drawn.showing === showing ? drawn.targets[(showing && this.#places.get(showing))?.cursor ?? 0] : undefined
    return under && !under.private && !(now && this.#rowNow(under.id)) ? `${this.#words.selected}: ${under.say}` : ''
  }

  #context(): { screen: string; selected: string; wrote?: { line: string; whole: string } } {
    const plain = this.#router.current.context?.() ?? ''
    const selected = this.#selected()
    const screen = [plain, selected].filter(Boolean).join('\n').slice(-ITEM_LIMIT)
    return selected ? { screen, selected, wrote: { line: selected.slice(-screen.length), whole: screen } } : { screen, selected }
  }

  #rowNow(id: string, of?: string): 'kept' | 'gone' | false {
    const view = this.#drawn?.view
    const rows = () => (view?.kind === 'list' && (of === undefined || view.action.id === of) ? view.action.targets() : undefined)
    const kept = reading(() => rows()?.find(row => row.id === id)?.private)
    return kept === undefined ? 'gone' : kept === false ? false : 'kept'
  }

  async #ask(
    voice: VoiceOptions,
    said: { words: string; audio: Audio; life: Lifetime },
    navigate: boolean,
    moved: () => boolean,
    mine: () => boolean,
  ): Promise<{ answer: Answer; more: boolean }> {
    const gone = () => said.life.ended || moved()
    const asking = (model: NavigatorModel): NavigatorModel => ({
      choose: async (question, life) => {
        const choose = model.choose
        if (gone()) throw new LifetimeEnded()
        const log = this.#logged?.log
        const started = Date.now()
        const options = question.options.length
        try {
          const chances = await Reflect.apply(choose, model, [question, life])
          if (!gone()) log?.add('voice.nav', { outcome: 'answered', options, ms: Date.now() - started })
          return chances
        } catch (error) {
          if (!(error instanceof LifetimeEnded) && !gone())
            log?.add('voice.nav', { outcome: 'failed', options, ms: Date.now() - started, ...failureOf(error) })
          throw error
        }
      },
    })
    const noted: Array<{ stood: Meant; of: Named; action?: string; target?: string }> = []
    const own = () => navigator(asking(voice.model ?? matchWords))
    const agents = [...(navigate ? [own()] : []), ...(voice.agents ?? [])]
    for (const [index, agent] of agents.entries()) {
      if (gone()) throw new LifetimeEnded()
      const began = this.#moves
      const offered = this.#reachable()
      const first = { ...this.#context(), actions: offered, rolling: voice.rolling?.items() ?? [] }
      const own = navigate && index === 0
      const line = first.wrote
      const other = () => this.#selected(true) !== first.selected
      const heard = {
        ...said,
        actions: first.actions,
        rolling: first.rolling,
        hasNext: index < agents.length - 1,
        ...(voice.otherwise === undefined ? {} : { otherwise: voice.otherwise }),
        ...(first.screen ? { screen: first.screen } : {}),
        ...(line ? { [WROTE]: (kept: boolean) => ((own && kept) || other() ? line : undefined) } : {}),
        [LEFT]: () => began !== this.#moves,
        [NOTE]: (stood: Meant, of: Named) => void noted.push({ stood, of, action: of.action, target: of.target }),
      }
      if (gone()) throw new LifetimeEnded()
      if (!own) this.#handed = true
      const given = await agent(heard)
      if (!mine()) throw new LifetimeEnded()
      const answer = once(given, mine, candidate => {
        const of = (candidate ?? given) as Named
        const note = noted.find(told => told.of === of)
        return note && of.action === note.action && of.target === note.target ? note.stood : undefined
      })
      if (answer.kind !== 'notMine') {
        this.#logged?.log.add('voice.verdict', { kind: answer.kind, agent: index })
        return { answer, more: navigate && index === 0 && agents.length > 1 }
      }
    }
    this.#logged?.log.add('voice.verdict', { kind: 'notMine', agent: agents.length })
    return { answer: NONE, more: false }
  }

  #act(verdict: Verdict, pass?: () => void, meant: Meanings = () => undefined): void {
    if (verdict.kind === 'none' || verdict.kind === 'notMine') return this.notice(this.#words.noMatch)
    if (verdict.kind === 'handled') {
      if (verdict.say !== undefined) this.notice(verdict.say)
      return this.redraw()
    }
    if (verdict.kind === 'sure') return this.#do(verdict.action, verdict.target, true, pass, meant())
    const moves = this.#moves
    const showings = showingsOf(this.#router)
    const showing = showings.current
    const still = () => showings.current === showing && showings.onPath(showing)
    const instead = pass && this.#voice?.instead
    if (moves !== this.#moves || !still()) return
    const which = this.#picker<Pick | null>({
      id: 'earshot.which',
      say: this.#words.which,
      risk: 'safe',
      targets: () => [
        ...verdict.candidates.map((candidate, index) => ({ id: String(index), say: candidate.say, value: candidate })),
        ...(instead ? [{ id: INSTEAD, say: instead, value: null }] : []),
      ],
      run: candidate => {
        if (!candidate) return still() ? pass?.() : undefined
        this.#do(candidate.action, candidate.target, this.#said, undefined, meant(candidate))
      },
    })
    this.#clear()
    this.#openOwn({ id: 'earshot.which', view: () => list({ title: this.#words.which, action: which }) }, (id, target) =>
      verdict.candidates.some(candidate => candidate.action === id && candidate.target === target),
    )
  }

  #do(id: string, targetId: string | undefined, said: boolean, pass?: () => void, meant?: Meant): void {
    const moves = this.#moves
    const turn = this.#turn
    const still = () => moves === this.#moves && turn === this.#turn
    if (meant) {
      const quietly = (started: Promise<void> | undefined) =>
        void started?.catch(() => void (still() && this.notice(this.#words.unavailable)))
      const drawn = this.#drawn
      const showing = showingsOf(this.#router).current
      const place = showing && this.#places.get(showing)
      const found = reading(() => (drawn && drawn.showing === showing && place ? this.#row(drawn, place, still) : undefined))
      const row = found === UNREAD ? undefined : found
      if (!still()) return
      const name = reading(() => row?.action.id)
      if (!still()) return
      const says = reading(() => (row && place ? drawn?.targets[place.cursor]?.say : undefined))
      if (drawn && row && drawn === this.#drawn && name === meant.action && row.target === meant.target && says === meant.told.say) {
        const { told } = meant
        const named = () => reading(() => row.action.say) === told.label && (reading(() => row.action.hint) ?? '') === (told.hint ?? '')
        const same = named()
        if (!still()) return
        if (same && drawn === this.#drawn) {
          const asTold: Told = (risk, now) =>
            reading(() => twice(() => risk() === told.risk && now?.private === told.private && now?.say === told.say && named())) === true
          return quietly(this.#choose(drawn, row, said, pass, asTold))
        }
      }
      return quietly(this.#begin(meant.listed, meant.action, meant.target, said, pass, still, () => false))
    }
    const rolled = this.#voice?.rolling?.items().find(item => item.action.id === id && item.target === targetId)?.action
    const found = this.#reachable().find(a => a.id === id) ?? rolled
    if (!still()) return
    if (!found) return this.notice(this.#words.unavailable)
    void this.#begin(found, id, targetId, said, pass, still)
  }

  #begin(
    found: Action,
    id: string,
    targetId: string | undefined,
    said: boolean,
    pass: (() => void) | undefined,
    still: () => boolean,
    asTold?: Told,
  ): Promise<void> | undefined {
    const row = id !== BACK && this.#own.get(this.#router.current)?.(id, targetId)
    if (!still()) return undefined
    if (row && !this.#shut()) return undefined
    return this.#start(found, targetId, said, pass, asTold)
  }

  #jumps(chosen: Action, targetId?: string): boolean {
    if (this.#router.anywhere(chosen)) return true
    const rolled = this.#voice?.rolling?.items().some(item => item.action.id === chosen.id && item.target === targetId) ?? false
    return rolled && !this.#reachable().some(a => a.id === chosen.id)
  }

  #picked(item: number): void {
    const shown = this.#frames.menu
    const showing = showingsOf(this.#router).current
    if (!showingsOf(this.#router).onPath(showing) || (shown !== undefined && shown !== showing)) return
    const id = [...this.#items].find(([, number]) => number === item)?.[0]
    const folded = this.#drawn?.folded ?? []
    if (id === MORE && folded.length) {
      return this.#openOwn(
        { id: MORE, view: () => list({ title: this.#words.more, action: this.#chooser(folded) }) },
        (id, target) => target === undefined && folded.some(a => a.id === id),
      )
    }
    const moves = this.#moves
    const found = this.#router.actions().find(a => a.id === id)
    if (moves !== this.#moves) return
    if (!found) return this.notice(this.#words.unavailable)
    void this.#start(found)
  }

  async #start(chosen: Action, targetId?: string, said = false, pass?: () => void, asTold?: Told): Promise<void> {
    const moves = this.#moves
    const turn = this.#turn
    const showings = showingsOf(this.#router)
    const showing = showings.current
    const why = chosen.blocked()
    if (why !== null) {
      this.#acted(chosen, chosen.risk, said, false, 'blocked', 0)
      return this.notice(why)
    }
    const targets = chosen.targets()
    if (moves !== this.#moves || !showings.onPath(showing)) return
    if (targets !== null && targetId === undefined) {
      if (chosen.choose) return chosen.choose()
      return this.#openOwn(
        { id: 'earshot.pick', view: () => list({ title: chosen.say, action: chosen }) },
        (id, target) => id === chosen.id && target !== undefined,
      )
    }
    const target = targets?.find(candidate => candidate.id === targetId)
    const risk = target?.risk ?? chosen.risk
    const whole = asTold && target ? asTold(() => risk, target) : true
    const work = asTold && madeHere(chosen) ? reading(() => chosen.run) : UNREAD
    const through = work !== UNREAD && unless(chosen, work)
    if (moves !== this.#moves || (asTold && turn !== this.#turn)) return
    if (asTold && !target) {
      this.#acted(chosen, risk, said, false, 'gone', 0)
      return this.notice(this.#words.gone)
    }
    const still = () => showings.current === showing && showings.onPath(showing)
    const ask = (row: string | undefined | typeof UNREAD) => this.#confirm(chosen, targetId, row, pass, still, moves, turn, said, risk)
    if (whole && (!asTold || through) && (risk === 'safe' || (risk === 'voice' && !said))) {
      return this.#run(chosen, targetId, said, risk, asTold && through ? { as: asTold, ask, through } : undefined)
    }
    ask(reading(() => target?.say))
  }

  #confirm(
    chosen: Action,
    targetId: string | undefined,
    row: string | undefined | typeof UNREAD,
    pass: (() => void) | undefined,
    still: () => boolean,
    moves: number,
    turn: number,
    voiced: boolean,
    risk: Risk,
  ): void {
    const instead = pass && this.#voice?.instead
    const label = reading(() => chosen.say)
    const run = madeHere(chosen) ? reading(() => chosen.run) : undefined
    if (moves !== this.#moves || !still() || turn !== this.#turn) return
    if (label === UNREAD || run === UNREAD || row === UNREAD) return this.notice(this.#words.unavailable)
    const through = run && unless(chosen, run)
    const asked = [
      `${label}${row === undefined ? '' : `: ${row}`}?`,
      this.#words.confirm,
      ...(instead ? [`${this.#words.swipe}: ${instead}`] : []),
    ]
    this.#show(asked.join('\n'))
    const shown: Told = (_, now) => reading(() => twice(() => now?.say === row && chosen.say === label)) === true
    this.#asking = {
      yes: () => void (still() && this.#run(chosen, targetId, false, risk, { as: shown, through, run, voiced, asked: true })),
      ...(instead ? { no: () => void (still() && pass()) } : {}),
    }
  }

  #named(chosen: Action): Scrubbed | undefined {
    const log = this.#logged?.log
    const id = reading(() => chosen.id)
    return log && id !== UNREAD ? actionNameOf(log, id, isEarshots(chosen)) : undefined
  }

  #acted(
    chosen: Action,
    risk: Risk,
    voiced: boolean,
    asked: boolean,
    outcome: Acted,
    ms: number,
    error?: unknown,
    named: { id: Scrubbed | undefined } = { id: this.#named(chosen) },
  ): void {
    const { id } = named
    if (outcome === 'target' || this.#pickers.has(chosen)) return
    const log = this.#logged?.log
    if (!log) return
    const via = voiced ? 'voice' : 'touch'
    log.add('app.action', { ...(id ? { id } : {}), via, risk, asked, outcome, ms, ...(outcome === 'failed' ? failureOf(error) : {}) })
  }

  // An action the shell made (choose, More, which one) starts another: it has to know the words chose it.
  async #run(
    chosen: Action,
    targetId: string | undefined,
    said: boolean,
    risk: Risk,
    told?: {
      as: Told
      ask?: (row: string | undefined | typeof UNREAD) => void
      through?: Unless
      run?: Action['run']
      voiced?: boolean
      asked?: boolean
    },
  ): Promise<void> {
    const began = Date.now()
    const from = showingsOf(this.#router).current
    const name = { id: this.#named(chosen) }
    const ended = (outcome: Acted, error?: unknown) =>
      this.#acted(chosen, risk, said || !!told?.voiced, !!told?.asked, outcome, Date.now() - began, error, name)
    try {
      const moves = this.#moves
      const turn = this.#turn
      const jumps = this.#jumps(chosen, targetId)
      if (moves !== this.#moves) return
      let left = false
      const shows = this.#shows
      const inputs = this.#inputs
      const still = () => (moves === this.#moves && (!told || turn === this.#turn) && !this.#life.ended) || ((left = true), false)
      const act = () => {
        if (told?.through) return told.through(targetId, still, told.as)
        const run = told?.run ?? chosen.run
        const asking = unless(chosen, run)
        if (asking) return asking(targetId, still, told?.as)
        if (told?.asked) {
          const now = reading(() => (targetId === undefined ? undefined : chosen.targets()?.find(target => target.id === targetId)))
          if (targetId !== undefined && now === undefined) return Promise.resolve({ done: false, why: 'gone' } as const)
          if (now === UNREAD || !told.as(() => risk, now)) return Promise.resolve({ done: false, why: 'changed', say: undefined } as const)
        }
        return Reflect.apply(run, chosen, [targetId]) as Promise<Outcome>
      }
      this.#said = said
      const running = jumps ? this.#router.jumping(act) : act()
      this.#said = false
      const outcome = await this.#life.guard(running)
      ended(left ? 'left' : outcome.done ? 'done' : outcome.why)
      if (left) return
      if (outcome.done) return this.redraw()
      const clear = () => inputs === this.#inputs && shows === this.#shows && progressOf(this.#glasses).card() === this.#over
      if (outcome.why === 'changed') {
        if (!still() || !clear()) return
        return told?.ask ? told.ask(outcome.say) : this.notice(this.#words.unavailable)
      }
      if (outcome.why === 'blocked') return this.notice(outcome.say)
      this.notice(outcome.why === 'gone' ? this.#words.gone : this.#words.unavailable)
    } catch (error) {
      if (error instanceof LifetimeEnded) {
        if (!this.#life.ended) ended((from as Lifetime | undefined)?.ended === false ? 'cancelled' : 'left')
        return
      }
      ended('failed', error)
      console.error(error)
      this.notice(this.#words.failed)
    }
  }
}
