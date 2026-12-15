import { LocalCliEngineSchema, type LocalCliEngine, type LocalCliEngineRow } from '@nessie/executor-protocol'

import { acceptOnly, operands } from './cli-options.js'
import { CliRefusal, CliUsageError, columns, printJson } from './cli-output.js'
import type { CliRun } from './cli-user.js'
import { findLocalCliAccount, localCliAccountsRoot, readLocalCliAccounts } from './local-cli-engine-accounts.js'
import {
  applyLocalCliEngineOperation, LocalCliEngineRefusal, type LocalCliEngineOperationInput,
} from './local-cli-engine-cli.js'
import { signInHere } from './local-cli-engine-sign-in.js'
import { setTeamCodexGrant, readTeamCodexGrant } from './local-cli-engine-settings.js'
import { detectLocalCliEngines, ownerCliEnvironment } from './local-cli-engine-detect.js'

/**
 * `ai local`: Claude Code and Codex on this computer, as the AI tab's **On this
 * computer** section shows them, through the same operations the apps run
 * (`local-inference engines`). Make available is per team; accounts added
 * here are this computer's and sign in with the CLI's own sign-in.
 */

const NAMES: Record<LocalCliEngine, string> = { 'claude-code': 'Claude Code', codex: 'Codex' }
const COMMAND = 'ai local'

const engineOf = (word: string | undefined): LocalCliEngine => {
  const parsed = LocalCliEngineSchema.safeParse(word)
  if (!parsed.success) throw new CliUsageError('Name the engine: claude-code or codex.', COMMAND)
  return parsed.data
}

const describeRow = (row: LocalCliEngineRow): string[] => {
  const name = row.name ? `${NAMES[row.engine]} · ${row.name}` : NAMES[row.engine]
  const program = row.engine === 'claude-code' ? 'claude' : 'codex'
  if (!row.installed) return [name, 'Not installed on this computer']
  if (!row.signedIn) {
    return [name, row.name ? `Signed out. Run nessie-computer ai local sign-in "${row.name}".`
      : `Signed out. Run ${program} once to sign in.`]
  }
  const offer = !row.available ? 'Make available: off (switched off for this team)'
    : row.offered === 'yes' ? 'Make available: on' : 'Make available: on (Nessie doesn\'t offer this yet)'
  return [name, row.account ?? 'Signed in', offer]
}

export const runAiLocal = async (run: CliRun): Promise<void> => {
  const [action = 'list', ...rest] = operands(run.options, 2, 3, COMMAND)
  acceptOnly(run.options, COMMAND, action === 'on' || action === 'off' ? ['--account'] : [])
  if (['add-team', 'share', 'unshare'].includes(action) && !run.options.team) {
    throw new CliUsageError('Choose the team with --team before changing shared inference.', COMMAND)
  }
  const team = await run.team()
  if (team.route !== 'local') {
    throw new CliRefusal('LOCAL_AI_SERVICE_TEAM', `${team.label} runs in the Nessie Computer service, `
      + 'which can\'t use your Claude Code or Codex sign-in.')
  }
  const accountsRoot = localCliAccountsRoot()
  const account = async (reference: string | undefined, engine?: LocalCliEngine) => {
    if (!reference) throw new CliUsageError('Name the account, in quotes when it has spaces.', COMMAND)
    const found = findLocalCliAccount(await readLocalCliAccounts(accountsRoot), engine, reference)
    if (!found) throw new CliRefusal('LOCAL_AI_ACCOUNT_NOT_FOUND', `This computer has no account called ${reference}.`)
    return found
  }
  const changeSharing = async (profileId: string, share: boolean) => {
    if (share) {
      const [status] = await detectLocalCliEngines({ accounts: [], accountsRoot, only: { engine: 'codex', profileId } })
      if (!status?.signedIn || !status.apiKeyAuth) {
        throw new CliUsageError('Only a named Codex project API account can serve team agents.', COMMAND)
      }
    }
    await setTeamCodexGrant(team.stateDir, team.executorId, profileId, share)
    const value = { shared: share, profileId, executorId: team.executorId }
    if (run.options.json) printJson(run.context, value)
    else run.context.out(share ? `Offered for team agents in ${team.label}, subject to Nessie approval.\n`
      : `Stopped offering this account for team agents in ${team.label}.\n`)
  }
  if (action === 'share' || action === 'unshare') {
    if (rest.length !== 1) throw new CliUsageError(`Use ai local ${action} "<account>".`, COMMAND)
    return changeSharing((await account(rest[0], 'codex')).id, action === 'share')
  }
  const projectKey = action === 'add-team'
  let operation: LocalCliEngineOperationInput
  if (action === 'list') {
    if (rest.length) throw new CliUsageError('ai local list takes nothing after it.', COMMAND)
    operation = { operation: 'list' }
  } else if (action === 'on' || action === 'off') {
    if (rest.length !== 1) throw new CliUsageError(`Use ai local ${action} claude-code|codex.`, COMMAND)
    const engine = engineOf(rest[0])
    const named = run.options.values.get('--account')
    operation = { operation: 'set', engine, available: action === 'on',
      profileId: named === undefined ? null : (await account(named, engine)).id }
  } else if (projectKey) {
    if (rest.length !== 1 || process.stdin.isTTY) {
      throw new CliUsageError('Pipe a project API key to ai local add-team "<account>".', COMMAND)
    }
    operation = { operation: 'add', engine: 'codex', name: rest[0]! }
  } else if (action === 'add') {
    if (rest.length !== 2) throw new CliUsageError('Use ai local add claude-code|codex "<name>".', COMMAND)
    operation = { operation: 'add', engine: engineOf(rest[0]), name: rest[1]! }
  } else if (action === 'sign-in' || action === 'remove') {
    if (rest.length !== 1) throw new CliUsageError(`Use ai local ${action} "<account>".`, COMMAND)
    operation = { operation: action, profileId: (await account(rest[0])).id }
  } else throw new CliUsageError(`ai local has no "${action}". Use list, on, off, add, add-team, share, unshare, sign-in or remove.`, COMMAND)
  if ((operation.operation === 'add' || operation.operation === 'sign-in') && !projectKey && !run.context.interactive) {
    throw new CliUsageError(`Run ai local ${action} in a terminal: it shows the provider's own sign-in.`, COMMAND)
  }
  const env = await ownerCliEnvironment()
  let rows: LocalCliEngineRow[]
  try {
    rows = await applyLocalCliEngineOperation(team.stateDir, operation, { accountsRoot,
      signIn: async (engine, program, directory) => {
        if (await signInHere(engine, program, env, directory, projectKey) !== 0) {
          if (projectKey) throw new CliUsageError('Codex could not sign in with the project API key.', COMMAND)
          run.context.out('The sign-in did not finish. Try again with nessie-computer ai local sign-in.\n')
        }
      } })
  } catch (error) {
    if (error instanceof LocalCliEngineRefusal) throw new CliRefusal(error.code, error.message)
    throw error
  }
  if (projectKey) return changeSharing((await account(rest[0], 'codex')).id, true)
  const listed = await Promise.all(rows.map(async row => ({ ...row, teamInference: Boolean(
    row.engine === 'codex' && row.profileId && await readTeamCodexGrant(team.stateDir, team.executorId, row.profileId),
  ) })))
  if (run.options.json) {
    printJson(run.context, listed)
    return
  }
  run.context.out(`On this computer, for ${team.label}:\n${columns(listed.map(row => row.teamInference ? [...describeRow(row), 'Team inference enabled'] : describeRow(row)), '  ')}\n`)
}
