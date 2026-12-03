import { appendFileSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'

const argv = process.argv.slice(2)
const sessionOption = argv.includes('--resume') ? '--resume' : '--session-id'
const sessionId = argv[argv.indexOf(sessionOption) + 1]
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
