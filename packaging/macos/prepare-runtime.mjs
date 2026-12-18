// The native helper is a custody dependency of every macOS executor package.
import { execFile } from 'node:child_process'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { prepareExecutorRuntime } from '../../scripts/prepare-runtime.mjs'
import { assertMontereyDeploymentTarget } from '../cli/release-plan.mjs'

const run = promisify(execFile)

export const prepareMacExecutorRuntime = async (repository, outputDirectory,
  executorVersion = process.env.NESSIE_EXECUTOR_VERSION ?? 'development', architecture) => {
  if (process.platform !== 'darwin') throw new Error('Prepare the macOS executor on macOS.')
  const selectedArch = architecture ?? process.arch
  if (!['arm64', 'x64'].includes(selectedArch)) throw new Error(`Unsupported macOS architecture: ${selectedArch}.`)
  const nodeExecutablePath = process.env.NESSIE_PACKAGED_NODE_PATH
    ? resolve(process.env.NESSIE_PACKAGED_NODE_PATH)
    : process.execPath
  if (!process.env.NESSIE_PACKAGED_NODE_PATH && selectedArch !== process.arch) {
    throw new Error('Build with Node for the target Mac architecture or set NESSIE_PACKAGED_NODE_PATH.')
  }
  if (!process.env.NESSIE_PACKAGED_NODE_PATH && process.versions.node.split('.')[0] !== '24') {
    throw new Error('Build the macOS packaged runtime with Node 24.')
  }
  const target = selectedArch === 'x64' ? 'x86_64-apple-darwin' : null
  if (selectedArch === 'x64') {
    await run('lipo', [nodeExecutablePath, '-verify_arch', 'x86_64'])
    const { stdout } = await run('otool', ['-arch', 'x86_64', '-l', nodeExecutablePath])
    assertMontereyDeploymentTarget(stdout)
  }
  const nativeHelperPath = process.env.NESSIE_EXECUTOR_NATIVE_HELPER_PATH
    ? resolve(process.env.NESSIE_EXECUTOR_NATIVE_HELPER_PATH)
    : join(repository, 'native/target', target ?? '', 'release/nessie-executor-native')
  if (!process.env.NESSIE_EXECUTOR_NATIVE_HELPER_PATH) {
    await run('cargo', ['build', '--release', ...(target ? ['--target', target] : []), '--manifest-path',
      join(repository, 'native/Cargo.toml')], { maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, ...(target ? { MACOSX_DEPLOYMENT_TARGET: '12.0' } : {}), NESSIE_EXECUTOR_VERSION: executorVersion } })
  }
  if (selectedArch === 'x64') {
    await run('lipo', [nativeHelperPath, '-verify_arch', 'x86_64'])
    const { stdout } = await run('otool', ['-arch', 'x86_64', '-l', nativeHelperPath])
    assertMontereyDeploymentTarget(stdout)
  }
  return prepareExecutorRuntime({ entryPoint: join(repository, 'src/index.ts'), outputDirectory,
    executorVersion, executorAppleTeamId: process.env.NESSIE_DESKTOP_SIGNING_TEAM_ID ?? '',
    nativeHelperPath, nodeExecutablePath })
}
