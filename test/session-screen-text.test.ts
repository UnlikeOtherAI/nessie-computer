import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

import { sessionScreenText } from '../src/coding-session/session-view.js'

const checkScreen = async (render: typeof sessionScreenText) => {
  assert.equal(await render(null), 'No screen has been captured yet.')
  const screen = { cols: 80, rows: 24, capturedAt: new Date().toISOString() }
  const text = await render({ ...screen, kind: 'terminal', ansi: '\x1b[31mReady\x1b[0m\r\nNext' })
  assert.equal(text.trimEnd(), 'Ready\nNext')
  const activity = await render({ ...screen, kind: 'activity', ansi: 'Finished' })
  assert.equal(activity.trimEnd(), 'Finished')
}

test('a source session renders terminal and activity screens independently', async () => {
  await checkScreen(sessionScreenText)
})

test('the bundled CommonJS renderer reads the first terminal screen', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nessie-screen-'))
  try {
    const outfile = join(dir, 'screen.cjs')
    await build({
      entryPoints: [fileURLToPath(new URL('../src/coding-session/session-view.ts', import.meta.url))],
      bundle: true, format: 'cjs', platform: 'node', target: 'node24', minify: true, outfile,
    })
    const bundled = createRequire(import.meta.url)(outfile) as typeof import('../src/coding-session/session-view.js')
    await checkScreen(bundled.sessionScreenText)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
