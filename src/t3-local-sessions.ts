import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { T3LocalSnapshot } from '@nessie/executor-protocol'
import { ownedFile, readT3Runtime, t3DataDir } from './t3-connect-discovery.js'
import { verifyT3LocalSource, type VerifyBudget } from './t3-local-source.js'
import { readT3SessionDatabase } from './t3-session-reader.js'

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
export const readLocalT3Sessions = async (directory = t3DataDir()): Promise<T3LocalSnapshot | 'busy' | undefined> => {
  try {
    const runtime = await verifiedT3Runtime(directory)
    if (!runtime) return undefined
    const { environmentId, file } = runtime
    const sample = await readT3SessionDatabase(file)
    if (sample === 'busy' || !sample) return sample
    const live = await readT3Runtime(directory)
    if (live?.pid !== runtime.pid || live.port !== runtime.port) return undefined
    return { environmentId, ...sample }
  } catch { return undefined }
}
