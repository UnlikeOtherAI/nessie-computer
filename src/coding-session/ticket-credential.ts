import { canonicalExecutorJson } from '@nessie/executor-protocol'

export const ticketCredentialContext = (binding: object) =>
  'ticket-git-v2:' + canonicalExecutorJson(binding)

/** Same validation at enrollment and at use. No passphrase prompts or trailing key material. */
export function validTicketCredential(kind: string, git: string, model: string): boolean {
  if (!/^[a-zA-Z0-9_-]{12,512}$/u.test(model)) return false
  if (kind === 'github' || kind === 'forgejo') return /^[a-zA-Z0-9_-]{12,1024}$/u.test(git)
  if (kind !== 'ssh' || git.length > 12000) return false
  const key = /^-----BEGIN OPENSSH PRIVATE KEY-----\n([A-Za-z0-9+/=\n]+)\n-----END OPENSSH PRIVATE KEY-----\n?$/u
  const match = key.exec(git)
  if (!match) return false
  const data = Buffer.from(match[1]!, 'base64')
  // OpenSSH v1, unencrypted key, empty KDF options, exactly one identity.
  const prefix = Buffer.from('openssh-key-v1\0\0\0\0\x04none\0\0\0\x04none\0\0\0\0\0\0\0\x01')
  if (!data.subarray(0, prefix.length).equals(prefix) || data.length <= prefix.length + 8) return false
  const pub = data.readUInt32BE(prefix.length)
  const offset = prefix.length + 4 + pub
  if (pub < 16 || offset + 12 >= data.length || offset + 4 + data.readUInt32BE(offset) !== data.length) return false
  return data.readUInt32BE(offset + 4) === data.readUInt32BE(offset + 8)
}
