import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { command, days, readAll, USAGE } from './command.js'

const A = 'a'.repeat(32)
const B = 'b'.repeat(32)
const NOW = Date.parse('2026-12-02T10:00:00.000Z')
const HOUR = 3_600_000
const event = (n: number, t: number, more: Record<string, unknown> = {}) =>
  JSON.stringify({ t, s: 'k3f9', n, k: 'glasses.draw', l: 'info', d: { ms: n }, ...more })

let dir: string
const put = (day: string, install: string, name: string, ...lines: string[]) => {
  mkdirSync(join(dir, 'd', day, install), { recursive: true })
  writeFileSync(join(dir, 'd', day, install, `${name}.jsonl`), lines.join('\n'))
}
const run = (...argv: string[]) => command(['--dir', dir, ...argv], { env: {}, now: NOW })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'earshot-logs-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('earshot-logs', () => {
  it('prints the timeline of every batch in a folder, and what it read', async () => {
    put('2026-12-02', A, '093000000-x', event(1, NOW - HOUR), event(2, NOW - HOUR + 2, { l: 'warn', k: 'glasses.slow' }))
    put('2026-12-02', B, '093000000-y', event(1, NOW - HOUR + 1))
    const { code, out, err } = await run()
    expect(code).toBe(0)
    expect(out).toEqual([
      '2026-12-02 09:00:00.000  aaaaaa k3f9#1  info   glasses.draw  {"ms":1}',
      '2026-12-02 09:00:00.001  bbbbbb k3f9#1  info   glasses.draw  {"ms":1}',
      '2026-12-02 09:00:00.002  aaaaaa k3f9#2  warn   glasses.slow  {"ms":2}',
    ])
    expect(err).toEqual(['3 events from 2 batches, 2 installs, since 2026-12-01T10:00:00.000Z.'])
  })

  it('reads only the days --since reaches, and the day before, whose batches may hold a phone’s time a day ahead', async () => {
    put('2026-11-30', A, '120000000-x', event(1, NOW - HOUR))
    put('2026-11-30', A, '120000000-y', event(2, NOW - 30 * HOUR))
    put('2026-11-28', A, '120000000-x', event(3, NOW - HOUR))
    const { out, err } = await run('--since', '2d')
    expect(out.map(text => text.split('  ')[1])).toEqual(['aaaaaa k3f9#2', 'aaaaaa k3f9#1'])
    expect(err).toEqual(['2 events from 2 batches, 1 install, since 2026-11-30T10:00:00.000Z.'])
  })

  it('takes --since, --install, --level and --kind together', async () => {
    put('2026-12-02', A, '093000000-x', event(1, NOW - 2 * HOUR, { l: 'error' }), event(2, NOW - 20 * 60_000, { l: 'error' }))
    put('2026-12-02', A, '093000000-y', event(3, NOW - 10 * 60_000, { l: 'warn', k: 'voice.stt' }), event(4, NOW - 60_000, { l: 'info' }))
    put('2026-12-02', B, '093000000-x', event(5, NOW - 60_000, { l: 'error' }))
    const { out } = await run('--since', '30m', '--install', 'aaaa', '--level', 'warn', '--kind', 'glasses.')
    expect(out.map(text => text.split('  ')[1])).toEqual(['aaaaaa k3f9#2'])
    expect((await run('--since=1h', '--kind=voice')).out.map(text => text.split('  ')[1])).toEqual(['aaaaaa k3f9#3'])
  })

  it('prints the events as JSON lines with their install', async () => {
    put('2026-12-02', A, '093000000-x', event(1, NOW - HOUR))
    const { out } = await run('--jsonl')
    expect(out.map(text => JSON.parse(text))).toEqual([
      { t: NOW - HOUR, s: 'k3f9', n: 1, k: 'glasses.draw', l: 'info', d: { ms: 1 }, i: A },
    ])
  })

  it('reads a batch of broken lines as the events it holds', async () => {
    put('2026-12-02', A, '093000000-x', '{"t":', event(1, NOW - HOUR), '\u0000\u0001', '{"t":1e400}')
    const { code, out } = await run()
    expect(code).toBe(0)
    expect(out).toHaveLength(1)
  })

  it('says the usage when it is given what it does not take', async () => {
    for (const argv of [
      [],
      ['--dir'],
      ['--dir', 'a', '--bucket', 'b'],
      ['--dir', 'a', '--since', '1w'],
      ['--dir', 'a', '--since', '0h'],
      ['--dir', 'a', '--since', '-1h'],
      ['--dir', 'a', '--install', '../etc'],
      ['--dir', 'a', '--install', 'a'.repeat(33)],
      ['--dir', 'a', '--level', 'debug'],
      ['--dir', 'a', '--kind', ''],
      ['--dir', 'a', '--json'],
      ['--dir', 'a', 'stray'],
      ['--bucket', '../other'],
    ])
      expect(await command(argv, { env: {}, now: NOW })).toEqual({ code: 2, out: [], err: [USAGE] })
  })

  it('says which settings a bucket needs, and names no value of them', async () => {
    const env = { EARSHOT_LOGS_ACCESS_KEY_ID: 'KEY-id', EARSHOT_LOGS_SECRET_ACCESS_KEY: 'SECRET-value' }
    const { code, out, err } = await command(['--bucket', 'logs'], { env, now: NOW })
    expect({ code, out }).toEqual({ code: 2, out: [] })
    expect(err.join('\n')).toContain('EARSHOT_LOGS_ENDPOINT')
    expect(err.join('\n')).not.toMatch(/KEY-id|SECRET-value/)
  })

  it('says when it cannot read the folder', async () => {
    const { code, err } = await command(['--dir', join(dir, 'none')], { env: {}, now: NOW })
    expect(code).toBe(1)
    expect(err.join('\n')).toMatch(/No log folder/)
  })
})

describe('reading the batches', () => {
  it('starts no read once one has failed, and gives the failure only once the reads on their way have settled', async () => {
    const started: string[] = []
    const waiting: (() => void)[] = []
    const source = {
      keys: async () => [],
      read: (key: string) => {
        started.push(key)
        return key === 'k0' ? Promise.reject(new Error('403')) : new Promise<string>(done => waiting.push(() => done('')))
      },
    }
    let settled = false
    const reading = readAll(
      source,
      Array.from({ length: 9 }, (_, i) => `k${i}`),
      () => {},
    ).finally(() => (settled = true))
    reading.catch(() => {})
    await new Promise(go => setTimeout(go, 0))
    expect([started.includes('k8'), settled]).toEqual([false, false])
    for (const go of waiting.splice(0)) go()
    await expect(reading).rejects.toThrow('403')
    expect(started.includes('k8')).toBe(false)
  })
})

describe('the days earshot-logs reads', () => {
  it('runs from the day before the earliest time to the day of the latest, in UTC', () => {
    expect(days(Date.parse('2026-11-30T23:00:00Z'), Date.parse('2026-12-02T01:00:00Z'))).toEqual([
      '2026-11-29',
      '2026-11-30',
      '2026-12-01',
      '2026-12-02',
    ])
  })
})
