import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Run inside the real stdio bridge. Drop its successful start reply before the daemon receives it.
if (process.argv.includes('serve-coding-session-mcp')) {
  const directory = process.env.NESSIE_TEST_DROP_START_REPLY_DIR
  const write = process.stdout.write.bind(process.stdout)
  process.stdout.write = (chunk, ...args) => {
    const { result } = JSON.parse(String(chunk))
    if (!result?.isError && result?.content?.some(item => item.type === 'text' && JSON.parse(item.text).sessionId)) {
      writeFileSync(join(directory, 'start-reply-ready'), '')
      const release = setInterval(() => {
        if (existsSync(join(directory, 'drop-start-reply'))) {
          clearInterval(release)
          process.exit(0)
        }
      }, 25)
      return true
    }
    return write(chunk, ...args)
  }
}
