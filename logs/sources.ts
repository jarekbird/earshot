import { createHash, createHmac } from 'node:crypto'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { installOf } from './events.js'

export interface Source {
  keys(day: string, install: string): Promise<string[]>
  read(key: string): Promise<string>
}

const INSTALL = /^[0-9a-f]{32}$/

async function entries(path: string) {
  try {
    return await readdir(path, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

export function folder(dir: string): Source {
  return {
    async keys(day, install) {
      const found = await stat(dir).catch(() => undefined)
      if (!found?.isDirectory()) throw new Error(`No log folder at ${dir}.`)
      const root = await realpath(dir)
      const dayDir = await realpath(join(dir, 'd', day)).catch(() => '')
      if (dayDir !== join(root, 'd', day)) return []
      const installs = (await entries(join(dir, 'd', day))).filter(
        entry => entry.isDirectory() && INSTALL.test(entry.name) && entry.name.startsWith(install),
      )
      const keys = await Promise.all(
        installs.map(async ({ name }) =>
          (await entries(join(dir, 'd', day, name))).filter(entry => entry.isFile()).map(entry => `d/${day}/${name}/${entry.name}`),
        ),
      )
      return keys.flat().filter(key => installOf(key))
    },
    async read(key) {
      if (!installOf(key)) throw new Error(`${key} is not a batch.`)
      const root = await realpath(dir)
      const file = await realpath(join(dir, ...key.split('/')))
      if (file !== join(root, ...key.split('/')) || !file.startsWith(root + sep)) throw new Error(`${key} is reached through a link.`)
      return readFile(file, 'utf8')
    },
  }
}

interface Signing {
  url: URL
  headers: Record<string, string>
  keyId: string
  secret: string
  region: string
}

const encode = (text: string) => encodeURIComponent(text).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const hmac = (key: string | Buffer, text: string) => createHmac('sha256', key).update(text).digest()

export function authorization({ url, headers, keyId, secret, region }: Signing): string {
  const amzDate = headers['x-amz-date']
  const day = amzDate.slice(0, 8)
  const path = url.pathname
    .split('/')
    .map(part => encode(decodeURIComponent(part)))
    .join('/')
  const query = [...url.searchParams]
    .map(([name, value]) => `${encode(name)}=${encode(value)}`)
    .sort()
    .join('&')
  const names = Object.keys(headers).sort()
  const request = [
    'GET',
    path,
    query,
    ...names.map(name => `${name}:${headers[name].trim()}`),
    '',
    names.join(';'),
    headers['x-amz-content-sha256'],
  ]
  const scope = `${day}/${region}/s3/aws4_request`
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(request.join('\n'))].join('\n')
  let key = hmac(`AWS4${secret}`, day)
  for (const part of [region, 's3', 'aws4_request']) key = hmac(key, part)
  const signature = createHmac('sha256', key).update(toSign).digest('hex')
  return `AWS4-HMAC-SHA256 Credential=${keyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`
}

interface BucketOptions {
  name: string
  keyId: string
  secret: string
  endpoint: string
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const unescape = (text: string) => text.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => ENTITIES[name])

export function bucket({ name, keyId, secret, endpoint }: BucketOptions): Source {
  const { protocol, hostname, username, password } = new URL(endpoint)
  if (username || password) throw new Error("The bucket's endpoint is named without a name or password: the keys go in their own settings.")
  const here = hostname === 'localhost' || hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(hostname)
  if (protocol !== 'https:' && !(protocol === 'http:' && here))
    throw new Error("The bucket's endpoint is named with https: its requests are signed.")
  async function get(path: string, query: Record<string, string>, what: string): Promise<string> {
    const url = new URL(endpoint)
    url.pathname = `/${name}${path}`
    url.search = Object.entries(query)
      .map(([key, value]) => `${encode(key)}=${encode(value)}`)
      .join('&')
    const sent = { 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD', 'x-amz-date': new Date().toISOString().replace(/[-:]|\.\d+/g, '') }
    const signature = authorization({ url, headers: { host: url.host, ...sent }, keyId, secret, region: 'auto' })
    let response: Response
    try {
      response = await fetch(url, { headers: { ...sent, authorization: signature }, redirect: 'manual' })
    } catch {
      throw new Error(`The bucket could not be reached for ${what}.`)
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`The bucket answered ${response.status} for ${what}.`)
    }
    return response.text()
  }

  return {
    async keys(day, install) {
      const prefix = `d/${day}/${install}`
      const keys: string[] = []
      let token = ''
      do {
        const xml = await get('', { 'list-type': '2', prefix, ...(token ? { 'continuation-token': token } : {}) }, `the list of ${prefix}`)
        for (const [, key] of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) keys.push(unescape(key))
        token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? unescape(/<NextContinuationToken>([^<]*)</.exec(xml)?.[1] ?? '') : ''
      } while (token)
      return keys.filter(key => installOf(key))
    },
    read(key) {
      if (!installOf(key)) return Promise.reject(new Error(`${key} is not a batch.`))
      return get(`/${key}`, {}, key)
    },
  }
}
