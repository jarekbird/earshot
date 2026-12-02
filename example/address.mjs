// Fact: a URL writes an IPv4 address inside IPv6 in hex, so 127.0.0.1 there reads [::ffff:7f00:1].
const LOOPBACK = /^(?:127(?:\.\d{1,3}){3}|\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\])$/
const onThisMachine = hostname => hostname === 'localhost' || hostname === '[::1]' || LOOPBACK.test(hostname)
const WRONG = 'EARSHOT_RELAY is the address of your relay alone: https, with no query, no fragment and no name or password.'
const WRONG_CLOUD = 'EARSHOT_CLOUD is the address of your alerts service alone: https, with no query, no fragment and no name or password.'
const NO_APP = "EARSHOT_CLOUD_APP is your app's public id at the alerts service, app_ and up to 64 letters, digits, _ or -."

export const relayAddress = given => alone(given, WRONG)

export function cloud(address, app) {
  const host = alone(address, WRONG_CLOUD)
  if (!host) return { host: '', app: '' }
  if (!/^app_[\w-]{1,64}$/.test(app ?? '')) throw new Error(NO_APP)
  return { host, app }
}

function alone(given, WRONG) {
  if (!given) return ''
  let relay
  try {
    relay = new URL(given)
  } catch {
    throw new Error(WRONG)
  }
  const plain = relay.protocol === 'http:' && onThisMachine(relay.hostname)
  if ((relay.protocol !== 'https:' && !plain) || /[?#]/.test(given) || relay.username || relay.password) throw new Error(WRONG)
  return `${relay.origin}${relay.pathname.replace(/\/+$/, '')}`
}
