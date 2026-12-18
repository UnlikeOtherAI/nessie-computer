import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { T3LocalSnapshot } from '@nessie/executor-protocol'
import { z } from 'zod'
import { ownedFile, readT3Runtime, t3DataDir } from './t3-connect-discovery.js'
import { readT3Descriptor } from './t3-code-loopback.js'
import { verifyT3LocalSource, type VerifyBudget } from './t3-local-source.js'
import { readT3SessionDatabase } from './t3-session-reader.js'

const groupSettings = z.object({ threadGroupsEnabled: z.literal(true) })
const supportsGroups = async (directory: string) => {
  const file = join(directory, 'settings.json')
  try {
    return await ownedFile(file, 4 * 1024 * 1024)
      && groupSettings.safeParse(JSON.parse(await readFile(file, 'utf8'))).success
  } catch { return false }
}

export const verifiedT3Runtime = async (directory = t3DataDir(), bearer = false, budget?: VerifyBudget) => {
  try {
    const runtime = await readT3Runtime(directory)
    if (!runtime) return undefined
    const identity = join(directory, 'environment-id')
    const file = join(directory, 'statev2.sqlite')
    if (!await ownedFile(identity, 128) || !await ownedFile(file)) return undefined
    const environmentId = (await readFile(identity, 'utf8')).trim()
    if (!await verifyT3LocalSource(directory, runtime, bearer, budget)) return undefined
    return { ...runtime, environmentId, file }
  } catch { return undefined }
}

// T3 Code v2's local sidebar projection. Do not open the event log, messages,
// credentials or provider sessions. Only the current user's running server
// qualifies, and an unknown schema withdraws the list.
export async function openLocalT3Sessions(directory = t3DataDir()) {
  const runtime = await verifiedT3Runtime(directory)
  if (!runtime) return undefined
  const { environmentId, file } = runtime
  const read = async (threadId?: string): Promise<T3LocalSnapshot | 'busy' | undefined> => {
    if (!await ownedFile(file)) return undefined
    const [sample, groups, descriptor] = await Promise.all([
      readT3SessionDatabase(file, false, threadId), supportsGroups(directory),
      readT3Descriptor(runtime).catch(() => undefined),
    ])
    if (sample === 'busy' || !sample) return sample
    const live = await readT3Runtime(directory)
    if (live?.pid !== runtime.pid || live.port !== runtime.port) return undefined
    if (descriptor && descriptor.environmentId !== environmentId) return undefined
    const groupsAvailability = descriptor?.capabilities?.threadGroups
      ? groups ? 'enabled' : 'disabled' : 'unsupported'
    return { environmentId, ...sample, groupsAvailability, supportsGroups: groupsAvailability === 'enabled',
      supportsOrganize: Boolean(descriptor) }
  }
  return { directory, runtime, environmentId, read }
}

export const readLocalT3Sessions = async (directory = t3DataDir()) => {
  try { return await (await openLocalT3Sessions(directory))?.read() }
  catch { return undefined }
}
