import assert from 'node:assert/strict'
import test from 'node:test'

import {
  assertSafeUrl,
  resolveVettedAddresses,
  safeFetch,
  UrlSafetyError,
  validatePublicHostname,
} from '../packages/support/src/url-safety.js'

test('url-safety blocks uncompressed IPv6, transitional/NAT64 ranges, zone IDs, and trailing dots', async () => {
  const blockedHosts = [
    '0:0:0:0:0:0:0:1',
    '0:0:0:0:0:0:0:0',
    '::0001',
    '0:0:0:0:0:ffff:127.0.0.1',
    '0:0:0:0:0:ffff:169.254.169.254',
    '0:0:0:0:0:ffff:7f00:1',
    '::ffff:0:127.0.0.1',
    '64:ff9b::169.254.169.254',
    '64:ff9b:1::1',
    '::7f00:1',
    '2002:7f00:1::1',
    '2001:0::1',
    '2001:2::1',
    '100::1',
    'fec0::1',
    'ff02::1',
    'fe80::1%eth0',
    'localhost.',
    'metadata.google.internal.',
    'host.docker.internal.',
    'printer.local.',
  ]
  for (const host of blockedHosts) {
    assert.throws(() => validatePublicHostname(host), UrlSafetyError, `expected blocked host: ${host}`)
    await assert.rejects(() => resolveVettedAddresses(host), UrlSafetyError, `expected rejected host: ${host}`)
  }

  assert.equal(validatePublicHostname('2606:4700:4700::1111'), '2606:4700:4700::1111')
  assert.deepEqual(await resolveVettedAddresses('2606:4700:4700::1111'), ['2606:4700:4700::1111'])
  for (const allowedIpv4 of ['192.0.1.1', '192.0.3.1', '198.51.101.1', '203.0.114.1']) {
    assert.equal(validatePublicHostname(allowedIpv4), allowedIpv4)
  }
  for (const blockedIpv4 of ['192.0.0.1', '192.0.2.1', '198.51.100.1', '203.0.113.1']) {
    assert.throws(() => validatePublicHostname(blockedIpv4), UrlSafetyError, `expected blocked IPv4: ${blockedIpv4}`)
  }
  await assert.rejects(
    () => assertSafeUrl('https://public.example/', {
      resolveHost: async () => ['64:ff9b::169.254.169.254'],
    }),
    UrlSafetyError,
  )
  await assert.rejects(
    () => safeFetch('https://public.example/start', undefined, {
      resolveHost: async () => ['93.184.216.34'],
      fetchImpl: async () => new Response(null, {
        status: 302,
        headers: { location: 'https://[64:ff9b::169.254.169.254]/latest/meta-data/' },
      }),
    }),
    UrlSafetyError,
  )
})
