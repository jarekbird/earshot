import { describe, expect, it } from 'vitest'
import { installOf, jsonLine, line, merger, type Batch, type Filter } from './events.js'

const A = 'a'.repeat(32)
const B = 'b'.repeat(32)
const T = Date.parse('2026-12-01T12:00:00.000Z')
const event = (n: number, t: number, more: Record<string, unknown> = {}) =>
  JSON.stringify({ t, s: 'k3f9', n, k: 'glasses.draw', l: 'info', d: { ms: n }, ...more })
const batch = (install: string, ...lines: string[]): Batch => ({ install, text: lines.join('\n') })
const all = { since: T - 1 }
const merge = (batches: readonly Batch[], filter: Filter) => {
  const merged = merger(filter)
  batches.forEach((batch, at) => merged.add(batch, at))
  return merged.events()
}

describe('the timeline earshot-logs reads', () => {
  it('keeps the copy of an event from the batch listed first, whichever batch was read first', () => {
    const first = batch(A, event(1, T, { d: { ms: 1 } }))
    const later = batch(A, event(1, T, { d: { ms: 2 } }))
    const inOrder = merger(all)
    inOrder.add(first, 0)
    inOrder.add(later, 1)
    const reversed = merger(all)
    reversed.add(later, 1)
    reversed.add(first, 0)
    expect([inOrder.events()[0]?.d, reversed.events()[0]?.d]).toEqual([{ ms: 1 }, { ms: 1 }])
  })

  it('takes each batch as it comes and keeps only the events its filter takes, so the batches need not all be held at once', () => {
    const merged = merger({ ...all, level: 'error' })
    const big = batch(A, ...Array.from({ length: 1_000 }, (_, n) => event(n + 1, T)))
    merged.add(big, 0)
    merged.add(batch(A, event(2_000, T, { l: 'error' })), 1)
    expect(merged.events().map(e => e.n)).toEqual([2_000])
  })

  it('merges the batches of every install into one, by time, then install, session and number', () => {
    const events = merge(
      [batch(A, event(2, T + 5), event(3, T + 9)), batch(B, event(1, T + 5), event(7, T + 1)), batch(A, event(1, T + 5, { s: 'aaaa' }))],
      all,
    )
    expect(events.map(e => `${e.i[0]} ${e.s}#${e.n}`)).toEqual(['b k3f9#7', 'a aaaa#1', 'a k3f9#2', 'b k3f9#1', 'a k3f9#3'])
  })

  it('keeps one copy of an event a phone sent twice, and keeps events of two installs that share a session and number', () => {
    const events = merge([batch(A, event(1, T), event(2, T + 1)), batch(A, event(2, T + 1), event(3, T + 2)), batch(B, event(1, T))], all)
    expect(events.map(e => `${e.i[0]}#${e.n}`)).toEqual(['a#1', 'b#1', 'a#2', 'a#3'])
  })

  it('leaves out what happened before --since', () => {
    expect(merge([batch(A, event(1, T - 1), event(2, T), event(3, T + 1))], { since: T }).map(e => e.n)).toEqual([2, 3])
  })

  it('takes --install as an id or its first characters', () => {
    const batches = [batch(A, event(1, T)), batch(B, event(2, T))]
    expect(merge(batches, { ...all, install: 'aaa' }).map(e => e.n)).toEqual([1])
    expect(merge(batches, { ...all, install: B }).map(e => e.n)).toEqual([2])
  })

  it('takes --level as that level and worse', () => {
    const batches = [batch(A, event(1, T, { l: 'info' }), event(2, T, { l: 'warn' }), event(3, T, { l: 'error' }))]
    expect(merge(batches, { ...all, level: 'info' }).map(e => e.n)).toEqual([1, 2, 3])
    expect(merge(batches, { ...all, level: 'warn' }).map(e => e.n)).toEqual([2, 3])
    expect(merge(batches, { ...all, level: 'error' }).map(e => e.n)).toEqual([3])
  })

  it('keeps an event with no level, which an older app’s collector writes, and leaves it out only when --level is given', () => {
    const unleveled = JSON.stringify({ t: T, s: 'k3f9', n: 2, k: 'rpc.timeout', d: {} })
    const batches = [batch(A, event(1, T, { l: 'error' }), unleveled)]
    expect(merge(batches, all).map(e => e.n)).toEqual([1, 2])
    for (const level of ['info', 'warn', 'error'] as const) expect(merge(batches, { ...all, level }).map(e => e.n)).toEqual([1])
  })

  it('still skips a level that is there but is no level', () => {
    for (const l of [null, 'debug', 1, ''])
      expect(merge([batch(A, JSON.stringify({ t: T, s: 'k3f9', n: 1, k: 'x.y', l, d: {} }))], all)).toEqual([])
  })

  it('takes --kind as the start of a kind: a group, or one kind', () => {
    const batches = [batch(A, event(1, T, { k: 'glasses.draw' }), event(2, T, { k: 'glasses.slow' }), event(3, T, { k: 'voice.hold' }))]
    expect(merge(batches, { ...all, kind: 'glasses.' }).map(e => e.n)).toEqual([1, 2])
    expect(merge(batches, { ...all, kind: 'glasses.draw' }).map(e => e.n)).toEqual([1])
  })

  it('skips each line that is not an event, and reads the rest of the batch', () => {
    const bad = [
      'not json',
      '',
      '[1,2]',
      'null',
      JSON.stringify({ t: T, s: 'k3f9', n: 9, k: 'x.y', l: 'debug', d: {} }),
      JSON.stringify({ t: T, s: 'k3f9', n: 1.5, k: 'x.y', l: 'info', d: {} }),
      JSON.stringify({ t: 'soon', s: 'k3f9', n: 9, k: 'x.y', l: 'info', d: {} }),
      JSON.stringify({ t: T, s: 7, n: 9, k: 'x.y', l: 'info', d: {} }),
      JSON.stringify({ t: T, s: 'k3f9', n: 9, k: ['x'], l: 'info', d: {} }),
      JSON.stringify({ t: T, s: 'k3f9', n: 9, k: 'x.y', l: 'info', d: [] }),
      JSON.stringify({ t: T, s: 'k3f9', n: 9, k: 'x.y', l: 'info', d: null }),
      JSON.stringify({ t: T, s: 'k3f9', n: 9, k: 'x.y', l: 'info' }),
    ]
    expect(merge([batch(A, event(1, T), ...bad, event(2, T + 1))], all).map(e => e.n)).toEqual([1, 2])
  })

  it('skips a time no calendar holds, which would stop the printing of every other event', () => {
    const events = merge([batch(A, event(1, 1e300), event(2, T))], all)
    expect(events.map(e => e.n)).toEqual([2])
    expect(() => events.map(line)).not.toThrow()
  })

  it('skips an event nested too deep to print, and keeps the deepest a kind can declare', () => {
    const deep = `{"t":${T},"s":"k3f9","n":1,"k":"x.y","l":"info","d":${'{"x":'.repeat(100_000)}0${'}'.repeat(100_000)}}`
    const legal = event(2, T, { d: { a: { b: { c: { e: {} } } } } })
    const events = merge([batch(A, deep, legal, event(3, T))], all)
    expect(events.map(e => e.n)).toEqual([2, 3])
    expect(() => events.map(line)).not.toThrow()
  })

  it('takes the install from where the batch was kept, never from an event, and keeps nothing an event adds', () => {
    const [read] = merge([batch(A, event(1, T, { i: B, extra: 'x' }))], all)
    expect(read).toEqual({ t: T, s: 'k3f9', n: 1, k: 'glasses.draw', l: 'info', d: { ms: 1 }, i: A })
  })
})

describe('a line of the timeline', () => {
  it('says the time in UTC, the install, the session and number, the level, the kind and the fields', () => {
    const [read] = merge([batch(A, event(412, T + 2, { l: 'warn', k: 'glasses.slow', d: { input: 'tap', ms: 1840 } }))], all)
    expect(line(read)).toBe('2026-12-01 12:00:00.002  aaaaaa k3f9#412  warn   glasses.slow  {"input":"tap","ms":1840}')
  })

  it('shows - for an event with no level', () => {
    const [read] = merge([batch(A, JSON.stringify({ t: T, s: 'k3f9', n: 7, k: 'rpc.timeout', d: { ms: 5 } }))], all)
    expect(line(read)).toBe('2026-12-01 12:00:00.000  aaaaaa k3f9#7  -      rpc.timeout  {"ms":5}')
  })

  it('cannot be made into two lines or drive the terminal by a forged event', () => {
    const forged = event(1, T, {
      s: '\u001b]52;c;eA==\u0007',
      k: 'app.boot\n2026-12-01 12:00:00.000  ffffff k3f9#2  info   app.exit\r',
      d: { x: '\u007f\u001b[2J\u009b2J', y: '\u2028\u2029', z: 'a\u202eb\u2066\u{e0041}' },
    })
    const [read] = merge([batch(A, forged)], all)
    for (const printed of [line(read), jsonLine(read)]) {
      expect(printed).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u)
      expect(printed.split(/\r\n|\r|\n/)).toHaveLength(1)
    }
    expect(line(read)).toContain('app.boot\\u000a2026-12-01')
  })
})

describe('a JSON line of the timeline', () => {
  it('is the event with its install, and reads back as the event', () => {
    const [read] = merge([batch(A, event(1, T, { d: { odd: 'a\u2028b\u009b\u{e0041}' } }))], all)
    expect(JSON.parse(jsonLine(read))).toEqual(read)
    expect(JSON.parse(jsonLine(read)).i).toBe(A)
  })

  it('keeps an event with no level as it came, with no level made up for it', () => {
    const [read] = merge([batch(A, JSON.stringify({ t: T, s: 'k3f9', n: 7, k: 'rpc.timeout', d: {} }))], all)
    expect(JSON.parse(jsonLine(read))).toEqual({ t: T, s: 'k3f9', n: 7, k: 'rpc.timeout', d: {}, i: A })
  })
})

describe('where a batch was kept', () => {
  it('gives the install of a batch the relay keeps, and nothing for any other file', () => {
    expect(installOf(`d/2026-12-01/${A}/120000000-x1Y_-.jsonl`)).toBe(A)
    for (const key of [
      `d/2026-12-01/${A}/notes.txt`,
      `d/2026-12-01/${A.slice(1)}/120000000-x.jsonl`,
      `d/2026-12-01/${A.toUpperCase()}/120000000-x.jsonl`,
      `d/2026-12-01/${A}/sub/120000000-x.jsonl`,
      `e/2026-12-01/${A}/120000000-x.jsonl`,
    ])
      expect(installOf(key)).toBeUndefined()
  })
})
