import { describe, expect, it } from 'vitest'
import { cloud, relayAddress } from '../example/address.mjs'

describe("the relay's address, as the example's build takes it", () => {
  it.each([
    ['https://relay.example', 'https://relay.example'],
    ['https://relay.example/base/', 'https://relay.example/base'],
    ['http://localhost:8787/', 'http://localhost:8787'],
    ['http://[::ffff:127.0.0.1]:8787', 'http://[::ffff:7f00:1]:8787'],
    ['', ''],
    [undefined, ''],
  ])('takes %j as %j', (given, taken) => {
    expect(relayAddress(given)).toBe(taken)
  })

  it.each([
    'https://relay.example/?token=build-marker',
    'https://relay.example/#build-marker',
    'https://build-marker@relay.example',
    'https://relay.example/?',
    'http://relay.example',
    'build-marker',
  ])('refuses %s before anything is written, and does not say it back', given => {
    expect(() => relayAddress(given)).toThrow('EARSHOT_RELAY is the address of your relay alone')
    expect(() => relayAddress(given)).not.toThrow(/build-marker/)
  })
})

describe("the alerts service's address and the app's id there, as the example's build takes them", () => {
  it('takes an https address and an app id, and no alerts at all when no address is given', () => {
    expect(cloud('https://alerts.example/', 'app_Trader-1')).toEqual({ host: 'https://alerts.example', app: 'app_Trader-1' })
    expect(cloud(undefined, undefined)).toEqual({ host: '', app: '' })
    expect(cloud('https://alerts.example', `app_${'a'.repeat(64)}`).app).toHaveLength(68)
    expect(cloud('', 'app_unused')).toEqual({ host: '', app: '' })
  })

  it.each(['https://alerts.example/?token=build-marker', 'http://alerts.example', 'build-marker'])(
    'refuses the address %s, and does not say it back',
    given => {
      expect(() => cloud(given, 'app_x')).toThrow('EARSHOT_CLOUD is the address of your alerts service alone')
      expect(() => cloud(given, 'app_x')).not.toThrow(/build-marker/)
    },
  )

  it.each([undefined, '', 'build-marker', 'app_build marker', `app_${'a'.repeat(65)}`])(
    'refuses an address with the app id %j, since no pairing could be asked for',
    app => {
      expect(() => cloud('https://alerts.example', app)).toThrow('EARSHOT_CLOUD_APP is')
      expect(() => cloud('https://alerts.example', app)).not.toThrow(/build-marker/)
    },
  )
})
