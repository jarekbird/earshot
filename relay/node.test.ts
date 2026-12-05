import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { serve, settings } from './node.js'

const disk = vi.hoisted(() => ({ full: false }))
vi.mock('node:fs/promises', async real => {
  const fs = await real<typeof import('node:fs/promises')>()
  return {
    ...fs,
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
      if (!disk.full) return fs.writeFile(...args)
      await fs.writeFile(args[0], String(args[1]).slice(0, 10), args[2])
      throw new Error('The disk is full.')
    },
  }
})

async function running(maxBytes?: number) {
  const sent: string[] = []
  const server = await serve({
    key: 'sk-developer',
    upstream: 'https://upstream.example',
    maxBytes,
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (url, init) => {
      sent.push(`${String(url)} ${new Headers(init?.headers).get('authorization')}`)
      return new Response('{"text":"open voice"}', { status: 200 })
    },
  })
  onTestFinished(() => void server.close())
  return { sent, at: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

const call = (at: string, body: unknown) =>
  fetch(`${at}/api/v1/audio/transcriptions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

describe('the Node server', () => {
  it('answers a call over HTTP through the relay', async () => {
    const { sent, at } = await running()
    const answer = await call(at, { model: 'openai/whisper-large-v3-turbo', input_audio: { data: 'UklGRg==', format: 'wav' } })
    expect(answer.status).toBe(200)
    expect(answer.headers.get('access-control-allow-origin')).toBe('*')
    expect(await answer.json()).toEqual({ text: 'open voice' })
    expect(sent).toEqual(['https://upstream.example/api/v1/audio/transcriptions Bearer sk-developer'])
  })

  it('answers the check a browser makes first', async () => {
    const { at } = await running()
    const answer = await fetch(`${at}/api/alpha/decisions`, { method: 'OPTIONS' })
    expect(answer.status).toBe(204)
    expect(answer.headers.get('access-control-allow-headers')).toBe('content-type')
  })

  it('refuses a body over the limit', async () => {
    const { sent, at } = await running(500)
    const answer = await call(at, { model: 'openai/whisper-large-v3-turbo', input_audio: { data: 'x'.repeat(2_000), format: 'wav' } })
    expect(answer.status).toBe(413)
    expect(sent).toEqual([])
  })
})

describe('its settings', () => {
  it('come from the environment', () => {
    expect(
      settings({
        EARSHOT_RELAY_KEY: 'sk-developer',
        EARSHOT_RELAY_UPSTREAM: 'https://upstream.example',
        EARSHOT_RELAY_MODELS: 'a/one, b/two',
        PORT: '8123',
        HOST: '127.0.0.1',
      }),
    ).toEqual({ key: 'sk-developer', upstream: 'https://upstream.example', models: ['a/one', 'b/two'], port: 8123, hostname: '127.0.0.1' })
    expect(settings({ EARSHOT_RELAY_KEY: 'k', EARSHOT_RELAY_UPSTREAM: 'https://upstream.example' })).toEqual({
      key: 'k',
      upstream: 'https://upstream.example',
      port: 8787,
    })
  })

  it('are refused by the server when the upstream of its calls or the key is missing', () => {
    expect(() => serve(settings({ EARSHOT_RELAY_UPSTREAM: 'https://upstream.example' }))).toThrow('need the key')
    expect(() => serve(settings({ EARSHOT_RELAY_KEY: 'k' }))).toThrow('needs the address')
    expect(() => serve(settings({}))).toThrow('needs an upstream')
  })
})

const INSTALL = '0123456789abcdef0123456789abcdef'

function folder(): string {
  const made = mkdtempSync(join(tmpdir(), 'earshot-logs-'))
  onTestFinished(() => rmSync(made, { recursive: true, force: true }))
  return made
}

const files = (root: string) =>
  readdirSync(root, { recursive: true, encoding: 'utf8' })
    .map(file => file.replaceAll('\\', '/'))
    .filter(file => file.endsWith('.jsonl'))
    .sort()

describe('its log store, a folder', () => {
  it('is set by EARSHOT_RELAY_LOGS, alone if need be, with EARSHOT_RELAY_LOG_DAYS for how long it keeps them', () => {
    const { logs, logDays } = settings({ EARSHOT_RELAY_LOGS: folder(), EARSHOT_RELAY_LOG_DAYS: '7' })
    expect([typeof logs?.put, logDays]).toEqual(['function', 7])
    expect(settings({}).logs).toBeUndefined()
    expect(() => settings({ EARSHOT_RELAY_LOGS: folder(), EARSHOT_RELAY_LOG_DAYS: 'a week' })).toThrow('whole number of days')
  })

  it('takes a batch the server was sent, under its day and its install, in the folder and nowhere else', async () => {
    const root = folder()
    const server = await serve({ ...settings({ EARSHOT_RELAY_LOGS: root }), port: 0, hostname: '127.0.0.1' })
    onTestFinished(() => void server.close())
    const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const event = { t: Date.now(), s: 'k3f9', n: 1, k: 'app.boot', l: 'info', d: {} }
    const answer = await fetch(`${at}/v1/logs/${INSTALL}`, { method: 'POST', body: JSON.stringify({ events: [event] }) })
    expect(answer.status).toBe(204)
    const written = files(root)
    expect(written).toEqual([expect.stringMatching(new RegExp(`^d/\\d{4}-\\d{2}-\\d{2}/${INSTALL}/\\d{9}-[0-9a-f]{8}\\.jsonl$`))])
    expect(readFileSync(join(root, written[0]), 'utf8')).toBe(`${JSON.stringify(event)}\n`)
    if (process.platform !== 'win32') {
      expect(statSync(join(root, written[0])).mode & 0o777).toBe(0o600)
      expect(statSync(dirname(join(root, written[0]))).mode & 0o777).toBe(0o700)
    }
  })

  it('leaves no batch under its name, whole or in part, when the write of it failed', async () => {
    const root = folder()
    const server = await serve({ ...settings({ EARSHOT_RELAY_LOGS: root }), port: 0, hostname: '127.0.0.1' })
    onTestFinished(() => void server.close())
    const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const event = { t: Date.now(), s: 'k3f9', n: 1, k: 'app.boot', l: 'info', d: {} }
    disk.full = true
    onTestFinished(() => void (disk.full = false))
    const answer = await fetch(`${at}/v1/logs/${INSTALL}`, { method: 'POST', body: JSON.stringify({ events: [event] }) })
    expect(answer.status).toBe(500)
    expect(readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())).toEqual([])
  })

  it('keeps the first batch under a name two batches were given, and refuses the second', async () => {
    const root = folder()
    const logs = settings({ EARSHOT_RELAY_LOGS: root }).logs!
    const key = `d/2026-12-02/${INSTALL}/120000000-0123abcd.jsonl`
    await logs.put(key, 'first\n')
    await expect(logs.put(key, 'second\n')).rejects.toThrow()
    expect(readFileSync(join(root, key), 'utf8')).toBe('first\n')
    expect(readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())).toHaveLength(1)
  })

  it('deletes the days before the first it keeps, and nothing else in the folder', async () => {
    const root = folder()
    for (const day of ['2026-10-31', '2026-11-02', '2026-11-03', '2026-12-02']) {
      mkdirSync(join(root, 'd', day, INSTALL), { recursive: true })
      writeFileSync(join(root, 'd', day, INSTALL, '000000000-00000000.jsonl'), '{}\n')
    }
    mkdirSync(join(root, 'd', 'notes'))
    writeFileSync(join(root, 'd', 'notes', 'kept.jsonl'), 'mine')
    writeFileSync(join(root, 'readme.jsonl'), 'mine')
    await settings({ EARSHOT_RELAY_LOGS: root }).logs!.prune('2026-11-03')
    expect(files(root)).toEqual([
      'd/2026-11-03/0123456789abcdef0123456789abcdef/000000000-00000000.jsonl',
      'd/2026-12-02/0123456789abcdef0123456789abcdef/000000000-00000000.jsonl',
      'd/notes/kept.jsonl',
      'readme.jsonl',
    ])
  })

  it('deletes and writes nothing through a link out of the folder', async () => {
    const root = folder()
    const outside = folder()
    mkdirSync(join(outside, '2026-10-31'))
    writeFileSync(join(outside, '2026-10-31', 'mine.jsonl'), 'mine')
    symlinkSync(outside, join(root, 'd'))
    const { logs } = settings({ EARSHOT_RELAY_LOGS: root })
    await logs!.prune('2026-11-03')
    expect(readdirSync(join(outside, '2026-10-31'))).toEqual(['mine.jsonl'])
    await expect(logs!.put(`d/2026-12-02/${INSTALL}/000000000-00000000.jsonl`, '{}\n')).rejects.toThrow(/link/)
    expect(readdirSync(outside)).toEqual(['2026-10-31'])
  })

  it('deletes and writes nothing when the log folder itself is a link', async () => {
    const outside = folder()
    mkdirSync(join(outside, 'd', '2026-10-31'), { recursive: true })
    const linked = join(folder(), 'logs')
    symlinkSync(outside, linked)
    const { logs } = settings({ EARSHOT_RELAY_LOGS: linked })
    await logs!.prune('2026-11-03')
    expect(readdirSync(join(outside, 'd'))).toEqual(['2026-10-31'])
    await expect(logs!.put(`d/2026-12-02/${INSTALL}/000000000-00000000.jsonl`, '{}\n')).rejects.toThrow(/link/)
  })

  it('deletes nothing in a folder that holds no batches yet', async () => {
    await expect(settings({ EARSHOT_RELAY_LOGS: folder() }).logs!.prune('2026-11-03')).resolves.toBeUndefined()
  })

  it('counts the day in memory, and admits no batch past a cap even when many come at once', async () => {
    const { logs } = settings({ EARSHOT_RELAY_LOGS: folder() })
    const all = await Promise.all(Array.from({ length: 601 }, () => logs!.admit(INSTALL, 10, '2026-12-02')))
    expect(all.filter(one => one.admitted)).toHaveLength(600)
    expect(all.filter(one => one.newDay)).toHaveLength(1)
  })
})
