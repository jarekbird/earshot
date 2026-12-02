import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished } from 'vitest'
import { command } from './command.js'
import { authorization, bucket, folder } from './sources.js'

const A = 'a'.repeat(32)
const B = 'b'.repeat(32)
const DAY = '2026-12-01'

describe('a Node relay’s log folder', () => {
  let dir: string
  afterEach(() => rmSync(dir, { recursive: true, force: true }))
  const put = (key: string, text = '') => {
    mkdirSync(join(dir, ...key.split('/').slice(0, -1)), { recursive: true })
    writeFileSync(join(dir, ...key.split('/')), text)
  }

  it('gives the batches of a day, of every install or of those an id starts', async () => {
    dir = mkdtempSync(join(tmpdir(), 'earshot-logs-'))
    put(`d/${DAY}/${A}/120000000-one.jsonl`, 'first')
    put(`d/${DAY}/${A}/120500000-two.jsonl`)
    put(`d/${DAY}/${B}/120000000-one.jsonl`)
    put(`d/2026-12-02/${A}/000000000-one.jsonl`)
    put(`d/${DAY}/${A}/notes.txt`)
    put(`d/${DAY}/stray/120000000-one.jsonl`)
    const logs = folder(dir)
    expect((await logs.keys(DAY, '')).sort()).toEqual([
      `d/${DAY}/${A}/120000000-one.jsonl`,
      `d/${DAY}/${A}/120500000-two.jsonl`,
      `d/${DAY}/${B}/120000000-one.jsonl`,
    ])
    expect(await logs.keys(DAY, 'bb')).toEqual([`d/${DAY}/${B}/120000000-one.jsonl`])
    expect(await logs.keys('2026-11-30', '')).toEqual([])
    expect(await logs.read(`d/${DAY}/${A}/120000000-one.jsonl`)).toBe('first')
  })

  it('reads no file a link leads to, which could be anywhere on the machine', async () => {
    dir = mkdtempSync(join(tmpdir(), 'earshot-logs-'))
    put(`elsewhere/secret.jsonl`, 'not a batch')
    mkdirSync(join(dir, 'd', DAY, A), { recursive: true })
    symlinkSync(join(dir, 'elsewhere', 'secret.jsonl'), join(dir, 'd', DAY, A, '120000000-link.jsonl'))
    expect(await folder(dir).keys(DAY, '')).toEqual([])
  })

  it('reads nothing under a day folder that is a link out of the log folder', async () => {
    dir = mkdtempSync(join(tmpdir(), 'earshot-logs-'))
    put(`elsewhere/${A}/120000000-aaaaaaaa.jsonl`, '{"t":1,"s":"a","n":1,"k":"x.y","l":"info","d":{}}\n')
    mkdirSync(join(dir, 'd'), { recursive: true })
    symlinkSync(join(dir, 'elsewhere'), join(dir, 'd', DAY))
    expect(await folder(dir).keys(DAY, '')).toEqual([])
  })

  it('reads only a key the relay could have written', async () => {
    dir = mkdtempSync(join(tmpdir(), 'earshot-logs-'))
    await expect(folder(dir).read(`d/${DAY}/${A}/../../../../etc/passwd.jsonl`)).rejects.toThrow(/not a batch/)
  })

  it('says when the folder is not there', async () => {
    dir = join(tmpdir(), 'earshot-logs-none-of-mine')
    await expect(folder(dir).keys(DAY, '')).rejects.toThrow(/No log folder/)
  })
})

describe('the signature of a request to an S3 API', () => {
  const credentials = { keyId: 'AKIAIOSFODNN7EXAMPLE', secret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1' }
  const EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

  it('is the one AWS documents for reading an object', () => {
    const headers = {
      host: 'examplebucket.s3.amazonaws.com',
      range: 'bytes=0-9',
      'x-amz-content-sha256': EMPTY,
      'x-amz-date': '20130524T000000Z',
    }
    expect(authorization({ ...credentials, url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'), headers })).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    )
  })

  it('is the one AWS documents for listing a bucket, with the query in order', () => {
    const headers = { host: 'examplebucket.s3.amazonaws.com', 'x-amz-content-sha256': EMPTY, 'x-amz-date': '20130524T000000Z' }
    const url = new URL('https://examplebucket.s3.amazonaws.com/?prefix=J&max-keys=2')
    expect(authorization({ ...credentials, url, headers })).toMatch(
      /Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7$/,
    )
  })
})

interface Asked {
  url: string
  headers: IncomingHttpHeaders
}

async function fakeR2(objects: Record<string, string>, options: { page?: number; failing?: string } = {}) {
  const asked: Asked[] = []
  const server = createServer((request, response) => {
    asked.push({ url: request.url ?? '', headers: request.headers })
    const url = new URL(request.url ?? '/', 'http://fake')
    if (!String(request.headers.authorization).startsWith('AWS4-HMAC-SHA256 Credential=KEY/')) {
      response.statusCode = 403
      return response.end('<Error><Code>AccessDenied</Code></Error>')
    }
    if (url.pathname === '/logs-bucket' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? ''
      const from = Number(url.searchParams.get('continuation-token') ?? 0)
      const keys = Object.keys(objects)
        .filter(key => key.startsWith(prefix))
        .sort()
      const page = keys.slice(from, from + (options.page ?? 1000))
      const more = from + page.length < keys.length
      response.setHeader('content-type', 'application/xml')
      return response.end(
        `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>logs-bucket</Name><Prefix>${prefix}</Prefix>` +
          page.map(key => `<Contents><Key>${key}</Key><Size>1</Size></Contents>`).join('') +
          `<IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${from + page.length}</NextContinuationToken>` : ''}</ListBucketResult>`,
      )
    }
    const key = decodeURIComponent(url.pathname.slice('/logs-bucket/'.length))
    if (url.pathname.startsWith('/logs-bucket/') && key in objects && key !== options.failing) return response.end(objects[key])
    response.statusCode = key === options.failing ? 500 : 404
    response.end('<Error><Code>Nope</Code><Message>\u001b[2J</Message></Error>')
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  onTestFinished(() => new Promise<void>(done => server.close(() => done())))
  const address = server.address()
  const endpoint = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
  return { asked, endpoint, logs: bucket({ name: 'logs-bucket', keyId: 'KEY', secret: 'SECRET-never-sent', endpoint }) }
}

describe('an R2 bucket, through its S3 API', () => {
  it('follows no redirect: what it reads comes from its own endpoint alone', async () => {
    let elsewhere = 0
    const other = createServer((_, response) => {
      elsewhere++
      response.end('<ListBucketResult></ListBucketResult>')
    })
    await new Promise<void>(done => other.listen(0, '127.0.0.1', done))
    const otherPort = (other.address() as AddressInfo).port
    const moving = createServer((_, response) => {
      response.writeHead(302, { location: `http://127.0.0.1:${otherPort}/` })
      response.end()
    })
    await new Promise<void>(done => moving.listen(0, '127.0.0.1', done))
    onTestFinished(() => void (other.close(), moving.close()))
    const endpoint = `http://127.0.0.1:${(moving.address() as AddressInfo).port}`
    await expect(bucket({ name: 'b', keyId: 'K', secret: 'S', endpoint }).keys('2026-12-01', '')).rejects.toThrow(/302/)
    expect(elsewhere).toBe(0)
  })

  it('takes no name or password in its endpoint, which an error could print', () => {
    expect(() => bucket({ name: 'b', keyId: 'K', secret: 'S', endpoint: 'https://user:hunter2@r2.example' })).toThrow(
      /without a name or password/,
    )
  })

  it('is named with https, since what it sends is signed, but for one on this machine', () => {
    expect(() => bucket({ name: 'b', keyId: 'K', secret: 'S', endpoint: 'http://r2.example' })).toThrow(/https/)
    expect(() => bucket({ name: 'b', keyId: 'K', secret: 'S', endpoint: 'http://127.0.0.1:9000' })).not.toThrow()
  })

  const objects = {
    [`d/${DAY}/${A}/120000000-one.jsonl`]: 'first',
    [`d/${DAY}/${A}/120500000-two.jsonl`]: 'second',
    [`d/${DAY}/${B}/120000000-one.jsonl`]: 'third',
    [`d/2026-12-02/${A}/000000000-one.jsonl`]: 'next day',
    [`d/${DAY}/${A}/notes.txt`]: 'not a batch',
  }

  it('lists the batches of a day, page after page, and reads each one', async () => {
    const { logs } = await fakeR2(objects, { page: 1 })
    expect(await logs.keys(DAY, '')).toEqual([
      `d/${DAY}/${A}/120000000-one.jsonl`,
      `d/${DAY}/${A}/120500000-two.jsonl`,
      `d/${DAY}/${B}/120000000-one.jsonl`,
    ])
    expect(await logs.read(`d/${DAY}/${B}/120000000-one.jsonl`)).toBe('third')
  })

  it('asks only for the day and the install asked for, and never sends the secret', async () => {
    const { asked, logs } = await fakeR2(objects)
    expect(await logs.keys(DAY, 'bb')).toEqual([`d/${DAY}/${B}/120000000-one.jsonl`])
    expect(asked.map(({ url }) => new URL(url, 'http://fake').searchParams.get('prefix'))).toEqual([`d/${DAY}/bb`])
    expect(JSON.stringify(asked)).not.toContain('SECRET')
    expect(asked.map(({ headers }) => headers['x-amz-content-sha256'])).toEqual(['UNSIGNED-PAYLOAD'])
  })

  it('says which batch it could not read, with the status and nothing the bucket said', async () => {
    const { logs } = await fakeR2(objects, { failing: `d/${DAY}/${A}/120000000-one.jsonl` })
    const failed = logs.read(`d/${DAY}/${A}/120000000-one.jsonl`)
    await expect(failed).rejects.toThrow(`The bucket answered 500 for d/${DAY}/${A}/120000000-one.jsonl.`)
  })

  it('says when the bucket refuses the credentials', async () => {
    const { endpoint } = await fakeR2(objects)
    const refusing = bucket({ name: 'logs-bucket', keyId: 'OTHER', secret: 'x', endpoint })
    await expect(refusing.keys(DAY, '')).rejects.toThrow(`The bucket answered 403 for the list of d/${DAY}/.`)
  })
})

describe('earshot-logs --bucket', () => {
  it('reads the days in range from the bucket its settings name, and prints no credential', async () => {
    const now = Date.parse('2026-12-02T10:00:00.000Z')
    const text = JSON.stringify({ t: now - 60_000, s: 'k3f9', n: 1, k: 'glasses.draw', l: 'info', d: {} })
    const { asked, endpoint } = await fakeR2({
      [`d/2026-12-02/${A}/095900000-one.jsonl`]: text,
      [`d/2026-11-29/${A}/095900000-old.jsonl`]: text.replace('"n":1', '"n":2'),
    })
    const env = { EARSHOT_LOGS_ACCESS_KEY_ID: 'KEY', EARSHOT_LOGS_SECRET_ACCESS_KEY: 'SECRET-never-sent', EARSHOT_LOGS_ENDPOINT: endpoint }
    const result = await command(['--bucket', 'logs-bucket', '--since', '6h'], { env, now })
    expect(result).toEqual({
      code: 0,
      out: ['2026-12-02 09:59:00.000  aaaaaa k3f9#1  info   glasses.draw  {}'],
      err: ['1 event from 1 batch, 1 install, since 2026-12-02T04:00:00.000Z.'],
    })
    const prefixes = asked.map(({ url }) => new URL(url, 'http://fake').searchParams.get('prefix')).filter(Boolean)
    expect(prefixes).toEqual(['d/2026-12-01/', 'd/2026-12-02/'])
    expect(JSON.stringify(asked)).not.toContain('SECRET')
  })
})
