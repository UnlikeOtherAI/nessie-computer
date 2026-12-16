import { closeSync, constants, fstatSync, openSync, realpathSync } from 'node:fs'

export type TicketMount = { folder: string; dev: bigint; ino: bigint }

/** Hold the same descriptor until spawn duplicates it to fd 3 for bwrap --bind-fd. */
export function withTicketMount<T>(mount: TicketMount | undefined, spawn: (fd?: number) => T): T {
  if (!mount) return spawn()
  const fd = openSync(mount.folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const stat = fstatSync(fd, { bigint: true })
    if (stat.dev !== mount.dev || stat.ino !== mount.ino || realpathSync('/proc/self/fd/' + fd) !== mount.folder) {
      throw new Error('coding_session_call_refused')
    }
    return spawn(fd)
  } finally { closeSync(fd) }
}
