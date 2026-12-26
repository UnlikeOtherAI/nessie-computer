import { isIP } from 'node:net'

import { UrlSafetyError } from './redirect-policy.js'

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'host.docker.internal',
  'gateway.docker.internal',
  'metadata.google.internal',
])

const DECIMAL_OCTET = /^(?:0|[1-9]\d{0,2})$/
const HEX_GROUP = /^[0-9a-f]{1,4}$/

export const isBlockedIpv4Address = (value: string): boolean => {
  const rawParts = value.split('.')
  if (rawParts.length !== 4 || rawParts.some((part) => !DECIMAL_OCTET.test(part))) {
    return true
  }
  const parts = rawParts.map((part) => Number.parseInt(part, 10))
  if (parts.some((part) => Number.isNaN(part) || part < 0 || part > 255)) {
    return true
  }
  const first = parts[0]
  const second = parts[1]
  const third = parts[2]
  if (first === undefined || second === undefined || third === undefined) return true
  return (
    first === 0
    || first === 10
    || first === 127
    || (first === 100 && second >= 64 && second <= 127)
    || (first === 169 && second === 254)
    || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 0 && (third === 0 || third === 2))
    || (first === 192 && second === 168)
    || (first === 198 && (second === 18 || second === 19))
    || (first === 198 && second === 51 && third === 100)
    || (first === 203 && second === 0 && third === 113)
    || first >= 224
  )
}

const parseIpv4TailToGroups = (tail: string): [number, number] | null => {
  const parts = tail.split('.')
  if (parts.length !== 4 || parts.some((part) => !DECIMAL_OCTET.test(part))) return null
  const octets = parts.map((part) => Number.parseInt(part, 10))
  if (octets.some((octet) => octet < 0 || octet > 255)) return null
  const [a, b, c, d] = octets
  if (a === undefined || b === undefined || c === undefined || d === undefined) return null
  return [(a << 8) | b, (c << 8) | d]
}

const parseHexSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
  if (side === '') return []
  const tokens = side.split(':')
  const groups: number[] = []
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? ''
    if (allowIpv4Tail && index === tokens.length - 1 && token.includes('.')) {
      const pair = parseIpv4TailToGroups(token)
      if (!pair) return null
      groups.push(pair[0], pair[1])
      continue
    }
    if (!HEX_GROUP.test(token)) return null
    groups.push(Number.parseInt(token, 16))
  }
  return groups
}

/** Parse an IPv6 literal into its exact eight 16-bit hextets; returns null on malformed or zoned input. */
export const parseIpv6Groups = (value: string): number[] | null => {
  const normalized = value.toLowerCase()
  if (!normalized || normalized.includes('%')) return null
  const halves = normalized.split('::')
  if (halves.length > 2) return null
  if (halves.length === 1) {
    const groups = parseHexSide(halves[0] ?? '', true)
    return groups && groups.length === 8 ? groups : null
  }
  const head = parseHexSide(halves[0] ?? '', false)
  const tail = parseHexSide(halves[1] ?? '', true)
  if (!head || !tail) return null
  const missing = 8 - head.length - tail.length
  if (missing < 1) return null
  return [...head, ...Array.from({ length: missing }, () => 0), ...tail]
}

/**
 * 128-bit numeric IPv6 range filter covering unspecified/loopback, deprecated
 * IPv4-compatible (`::/96`), IPv4-mapped (`::ffff:0:0/96`), IPv4-translated
 * (`::ffff:0:0:0/96`), NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`), discard
 * (`100::/64`), Teredo (`2001::/32`), benchmarking (`2001:2::/48`), docs
 * (`2001:db8::/32`), 6to4 (`2002::/16`), ULA (`fc00::/7`), link-local
 * (`fe80::/10`), deprecated site-local (`fec0::/10`), and multicast (`ff00::/8`).
 */
export const isBlockedIpv6Address = (value: string): boolean => {
  const groups = parseIpv6Groups(value)
  if (!groups) return true
  const [g0, g1, g2, g3, g4, g5] = groups
  if (
    g0 === undefined || g1 === undefined || g2 === undefined
    || g3 === undefined || g4 === undefined || g5 === undefined
  ) {
    return true
  }
  const leadZero4 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0
  return (
    (leadZero4 && g4 === 0 && g5 === 0)
    || (leadZero4 && g4 === 0 && g5 === 0xffff)
    || (leadZero4 && g4 === 0xffff && g5 === 0)
    || (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0)
    || (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001)
    || (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0)
    || (g0 === 0x2001 && g1 === 0x0000)
    || (g0 === 0x2001 && g1 === 0x0002 && g2 === 0x0000)
    || (g0 === 0x2001 && g1 === 0x0db8)
    || g0 === 0x2002
    || (g0 & 0xfe00) === 0xfc00
    || (g0 & 0xffc0) === 0xfe80
    || (g0 & 0xffc0) === 0xfec0
    || (g0 & 0xff00) === 0xff00
  )
}

export const isBlockedIpAddress = (value: string): boolean => {
  if (value.includes('%')) return true
  const version = isIP(value)
  if (version === 4) return isBlockedIpv4Address(value)
  if (version === 6) return isBlockedIpv6Address(value)
  return true
}

export const validateStrictPublicHostname = (rawHostname: string): string => {
  const unwrapped = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '')
  const hostname = unwrapped.replace(/\.+$/, '')
  if (
    !hostname || hostname.includes('%') || BLOCKED_HOSTNAMES.has(hostname)
    || hostname.endsWith('.localhost') || hostname.endsWith('.local')
    || (isIP(hostname) !== 0 && isBlockedIpAddress(hostname))
  ) {
    throw new UrlSafetyError('Private or local network URLs are not allowed.')
  }
  return hostname
}
