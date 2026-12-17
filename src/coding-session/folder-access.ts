import { constants } from 'node:fs'
import { access, lstat } from 'node:fs/promises'

export const folderErrorCode = (error: unknown): string | undefined => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code && /^(?:EACCES|EPERM|ENOENT|ENOTDIR|EIO|ESTALE|ENODEV)$/u.test(code) ? code : undefined
}

/** Spawn reports the same errno for the executable and cwd. Check the directory separately. */
export const workingFolderError = async (folder: string): Promise<string | undefined> => {
  try {
    if (!(await lstat(folder)).isDirectory()) return 'ENOTDIR'
    await access(folder, constants.X_OK)
    return undefined
  } catch (error) {
    return folderErrorCode(error) ?? 'EIO'
  }
}

export const agentSpawnFailure = async (folder: string, code?: string) => {
  const folderCode = await workingFolderError(folder)
  if (folderCode) return { reason: 'folder_unreachable', detail: folderCode }
  return { reason: code === 'ENOENT' ? 'agent_missing' : 'agent_launch_failed' }
}
