import assert from 'node:assert/strict'
import { appendFileSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'

const argv = process.argv.slice(2)
const option = name => {
  const index = argv.indexOf(name)
  if (index !== -1) return argv[index + 1]
  return argv.find(arg => arg.startsWith(name + '='))?.slice(name.length + 1)
}
const resume = option('--resume')
const sessionOption = resume === undefined ? '--session-id' : '--resume'
const sessionId = resume ?? option('--session-id')
assert.match(sessionId ?? '', /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u)
const record = value => appendFileSync('claude-input.jsonl', JSON.stringify(value) + '\n')
const send = value => process.stdout.write(JSON.stringify(value) + '\n')
record({ sessionOption, sessionId })

createInterface({ input: process.stdin }).on('line', (line) => {
  const frame = JSON.parse(line)
  record(frame)
  if (frame.type === 'control_request' && frame.request?.subtype === 'initialize') {
    const account = JSON.parse(readFileSync('claude-account.json', 'utf8'))
    send({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id,
      response: { commands: [], models: [], account, pid: process.pid, session_state: 'idle' },
    } })
  } else if (frame.type === 'user') {
    const account = JSON.parse(readFileSync('claude-account.json', 'utf8'))
    send({ type: 'system', subtype: 'init', uuid: randomUUID(), session_id: sessionId })
    send({ type: 'assistant', uuid: randomUUID(), session_id: sessionId, message: {
      role: 'assistant', content: [{ type: 'text', text: `Account ${account.email} at ${account.organization}` }],
    } })
    send({ ...frame, isReplay: true, session_id: sessionId })
  }
})
