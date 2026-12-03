// Run inside the real stdio bridge. Drop its successful start reply before the daemon receives it.
if (process.argv.includes('serve-coding-session-mcp')) {
  const write = process.stdout.write.bind(process.stdout)
  process.stdout.write = (chunk, ...args) => {
    const { result } = JSON.parse(String(chunk))
    if (!result?.isError && result?.content?.some(item => item.type === 'text' && JSON.parse(item.text).sessionId)) {
      process.exit(0)
    }
    return write(chunk, ...args)
  }
}
