export class StoreError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StoreError'
  }
}

export interface Place {
  read(key: string): Promise<string | null>
  write(key: string, text: string): Promise<void>
  readonly lasts?: 'launches' | 'tests'
}

type LastingPlace = Place & { readonly lasts: 'launches' | 'tests' }

export interface Store {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  remove(key: string): Promise<void>
}

export interface StoreOptions {
  now?: () => number
}

export interface EvenStorage {
  getLocalStorage(key: string): Promise<string | null>
  setLocalStorage(key: string, value: string): Promise<boolean>
}

export type WebStorage = Pick<Storage, 'getItem' | 'setItem'>

export function evenPlace(bridge: EvenStorage): LastingPlace {
  return {
    lasts: 'launches',
    read: async key => (await bridge.getLocalStorage(key)) || null,
    write: async (key, text) => {
      if (!(await bridge.setLocalStorage(key, text))) throw new StoreError('The Even app did not store it.')
    },
  }
}

export function webPlace(storage?: WebStorage): Place {
  const web = (): WebStorage => storage ?? localStorage
  return {
    read: async key => web().getItem(key),
    write: async (key, text) => web().setItem(key, text),
  }
}

export function memoryPlace(): LastingPlace {
  const items = new Map<string, string>()
  return {
    lasts: 'tests',
    read: async key => items.get(key) ?? null,
    write: async (key, text) => void items.set(key, text),
  }
}

interface Copy {
  at: number
  value: string | null
  text: string | null
}

const MISSING: Copy = { at: -1, value: null, text: null }

const seal = (at: number, value: string | null) => JSON.stringify(value === null ? { earshot: 1, at } : { earshot: 1, at, value })

function open(text: string | null): Copy {
  if (!text) return MISSING
  try {
    const sealed: unknown = JSON.parse(text)
    if (
      sealed &&
      typeof sealed === 'object' &&
      'earshot' in sealed &&
      sealed.earshot === 1 &&
      'at' in sealed &&
      typeof sealed.at === 'number' &&
      (!('value' in sealed) || typeof sealed.value === 'string')
    ) {
      return { at: sealed.at, value: 'value' in sealed ? (sealed.value as string) : null, text }
    }
  } catch {}
  return { at: 0, value: text, text }
}

const lasting = (place: Place | undefined) => place?.lasts === 'launches' || place?.lasts === 'tests'

export function createStore(given: readonly [LastingPlace, ...Place[]], options: StoreOptions = {}): Store {
  const places: readonly Place[] = [...given]
  if (!lasting(places[0]))
    throw new StoreError(
      "A store's first place lasts across launches: the Even app's storage, evenPlace(bridge). An installed Even Hub app's web storage can start empty at each launch.",
    )
  const needed = places.some(place => place.lasts === 'launches') ? 'launches' : 'tests'
  const holds = places.map(place => place.lasts === needed)
  const now = options.now ?? Date.now
  const newest = new Map<string, number>()
  const tails = new Map<string, Promise<void>>()

  function inOrder<T>(key: string, work: () => Promise<T>): Promise<T> {
    const result = (tails.get(key) ?? Promise.resolve()).then(work)
    const tail = result.then(
      () => {},
      () => {},
    )
    tails.set(key, tail)
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key)
    })
    return result
  }

  async function copiesOf(key: string): Promise<(Copy | null)[]> {
    const reads = await Promise.allSettled(places.map(async place => place.read(key)))
    const copies = reads.map(read => (read.status === 'fulfilled' ? open(read.value) : null))
    if (copies.some(copy => copy)) newest.set(key, Math.max(newest.get(key) ?? 0, ...copies.map(copy => copy?.at ?? 0)))
    return copies
  }

  async function save(key: string, value: string | null): Promise<void> {
    if (!newest.has(key)) await copiesOf(key)
    const at = Math.max(now(), (newest.get(key) ?? 0) + 1)
    newest.set(key, at)
    const text = seal(at, value)
    const writes = (kind: boolean) =>
      places.flatMap((place, index) => (holds[index] === kind ? [(async () => place.write(key, text))()] : []))
    const lasting = writes(true)
    let mirrors: Promise<void>[] = []
    const confirmed = await Promise.any(lasting).then(
      () => {
        mirrors = writes(false)
        return true
      },
      () => false,
    )
    await Promise.allSettled([...lasting, ...mirrors])
    if (!confirmed) throw new StoreError(needed === 'launches' ? 'No place that lasts across launches stored it.' : 'No place stored it.')
  }

  async function load(key: string): Promise<string | null> {
    const copies = await copiesOf(key)
    const answered = copies.filter(copy => copy !== null)
    if (!answered.length) throw new StoreError('No place could be read.')
    const latest = answered.reduce((best, copy) => (copy.at > best.at ? copy : best))
    const text = latest.text
    if (text !== null) {
      await Promise.allSettled(
        places.map(async (place, index) => (copies[index] && copies[index].at < latest.at ? place.write(key, text) : undefined)),
      )
    }
    return latest.value
  }

  return {
    get: key => inOrder(key, () => load(key)),
    set: (key, value) => inOrder(key, () => save(key, value)),
    remove: key => inOrder(key, () => save(key, null)),
  }
}
