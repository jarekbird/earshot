import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { build, context } from 'esbuild'
import { cloud, relayAddress } from './address.mjs'

const here = (...path) => join(import.meta.dirname, ...path)
const relay = relayAddress(process.env.EARSHOT_RELAY)
const alerts = cloud(process.env.EARSHOT_CLOUD, process.env.EARSHOT_CLOUD_APP)
const keepsLogs = Boolean(relay) && process.env.EARSHOT_RELAY_KEEPS_LOGS === '1'
const options = {
  entryPoints: [here('main.ts')],
  bundle: true,
  format: 'esm',
  minify: true,
  define: {
    EARSHOT_RELAY: JSON.stringify(relay),
    EARSHOT_TRACE: 'false',
    EARSHOT_LOGS: JSON.stringify(keepsLogs),
    EARSHOT_CLOUD: JSON.stringify(alerts.host),
    EARSHOT_CLOUD_APP: JSON.stringify(alerts.app),
  },
  outfile: here('dist/main.js'),
  logLevel: 'error',
}
rmSync(here('dist'), { recursive: true, force: true })
mkdirSync(here('dist'), { recursive: true })
mkdirSync(here('build'), { recursive: true })
cpSync(here('index.html'), here('dist/index.html'))
const manifest = JSON.parse(readFileSync(here('app.json'), 'utf8'))
manifest.version = JSON.parse(readFileSync(here('package.json'), 'utf8')).version
const reached = [
  ...(relay
    ? [
        {
          says: `Sends your voice commands, and what the Listen screen hears, to this app's server, which turns them into words and actions.${
            keepsLogs
              ? " When you turn on log sharing, it also sends this app's log there: counts, timings and outcomes, never what you see or say. The server keeps it for 30 days, and turning sharing off deletes nothing it has."
              : ''
          }`,
          hosts: [new URL(relay).origin, new URL(relay).origin.replace(/^http/, 'ws')],
        },
      ]
    : []),
  ...(alerts.host
    ? [{ says: 'Pairs your phone with the alerts service, so alerts reach the glasses.', hosts: [new URL(alerts.host).origin] }]
    : []),
]
if (reached.length) {
  manifest.permissions.unshift({
    name: 'network',
    desc: reached.map(one => one.says).join(' '),
    whitelist: reached.flatMap(one => one.hosts),
  })
}
writeFileSync(here('build/app.json'), `${JSON.stringify(manifest, null, 2)}\n`)
if (process.argv.includes('--serve')) {
  const rebuilt = await context(options)
  await rebuilt.watch()
  const { port } = await rebuilt.serve({ servedir: here('dist'), host: '127.0.0.1', port: 5173 })
  console.log(`http://127.0.0.1:${port} serves the app and rebuilds it when you save. Ctrl+C stops it.`)
} else await build(options)
