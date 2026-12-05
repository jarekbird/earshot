export type Risk = 'safe' | 'confirm' | 'voice'

const RISKS: readonly unknown[] = ['safe', 'confirm', 'voice'] satisfies Risk[]

export interface Target<T> {
  id: string
  say: string
  value: T
  private?: boolean
  risk?: Risk
}

export interface TargetInfo {
  readonly id: string
  readonly say: string
  readonly private: boolean
  readonly risk?: Risk
}

export type Outcome =
  | { done: true }
  | { done: false; why: 'blocked'; say: string }
  | { done: false; why: 'target' }
  | { done: false; why: 'gone' }
  | { done: false; why: 'unknown' }

export type Told = (risk: () => Risk, target: { readonly say: string; readonly private: boolean } | undefined) => boolean

export const UNREAD = Symbol('what the app could not give when it was asked')
export function reading<T>(read: () => T): T | typeof UNREAD {
  try {
    return read()
  } catch {
    return UNREAD
  }
}

interface Changed {
  done: false
  why: 'changed'
  say: string | undefined | typeof UNREAD
}

export type Unless = (targetId: string | undefined, still: () => boolean, told: Told | undefined) => Promise<Outcome | Changed>

const UNLESS = new WeakMap<Action, { run: Action['run']; unless: Unless }>()

export const madeHere = (made: Action): boolean => UNLESS.has(made)

export function unless(made: Action, run: Action['run']): Unless | undefined {
  const kept = UNLESS.get(made)
  return kept?.run === run ? kept.unless : undefined
}

export interface Action {
  readonly id: string
  readonly say: string
  readonly hint?: string
  readonly risk: Risk
  blocked(): string | null
  targets(): readonly TargetInfo[] | null
  choose?(): void
  run(targetId?: string): Promise<Outcome>
}

interface Common {
  id: string
  say: string
  hint?: string
  risk: Risk
  blocked?: () => string | null
}

export interface PlainSpec extends Common {
  targets?: undefined
  run: () => void | Promise<void>
}

export interface TargetSpec<T> extends Common {
  targets: () => readonly Target<T>[]
  choose?: () => void
  run: (value: T) => void | Promise<void>
}

const EARSHOT = new WeakSet<Action>()

export const earshotAction = <T = never>(spec: PlainSpec | TargetSpec<T>, say?: () => string): Action => {
  const made = action(spec)
  if (say) Object.defineProperty(made, 'say', { get: say, enumerable: true })
  EARSHOT.add(made)
  return made
}

export const isEarshots = (made: Action): boolean => EARSHOT.has(made)

export function action<T = never>(spec: PlainSpec | TargetSpec<T>): Action {
  if (!RISKS.includes(spec.risk)) throw new RangeError('An action says its risk: safe, confirm or voice.')
  const blocked = () => spec.blocked?.() ?? null
  const made: Action = {
    id: spec.id,
    say: spec.say,
    ...(spec.hint === undefined ? {} : { hint: spec.hint }),
    risk: spec.risk,
    blocked,
    targets: () =>
      spec.targets
        ? spec
            .targets()
            .map(t => ({ id: t.id, say: t.say, private: t.private ?? false, ...(t.risk === undefined ? {} : { risk: t.risk }) }))
        : null,
    ...(spec.targets && spec.choose ? { choose: spec.choose } : {}),
    run: targetId => run(targetId, () => true),
  }
  UNLESS.set(made, { run: made.run, unless: run })
  return made

  function run(targetId: string | undefined, still: () => boolean): Promise<Outcome>
  function run(targetId: string | undefined, still: () => boolean, told: Told | undefined): Promise<Outcome | Changed>
  async function run(targetId: string | undefined, still: () => boolean, told?: Told): Promise<Outcome | Changed> {
    const why = blocked()
    if (why !== null) return { done: false, why: 'blocked', say: why }
    if (!spec.targets) {
      const work = spec.run
      const changed = told && !told(() => made.risk, undefined)
      if (!still()) return { done: false, why: 'gone' }
      if (changed) return { done: false, why: 'changed', say: undefined }
      await Reflect.apply(work, spec, [])
      return { done: true }
    }
    if (targetId === undefined) return { done: false, why: 'target' }
    const target = spec.targets().find(t => t.id === targetId)
    if (!target) return { done: false, why: 'gone' }
    const work = spec.run
    const { value } = target
    const now = {
      get say() {
        return target.say
      },
      get private() {
        return target.private ?? false
      },
    }
    const changed = told && !told(() => target.risk ?? made.risk, now)
    if (!still()) return { done: false, why: 'gone' }
    if (changed) return { done: false, why: 'changed', say: reading(() => target.say) }
    await Reflect.apply(work, spec, [value])
    return { done: true }
  }
}
