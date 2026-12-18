import { homedir } from 'node:os'

import {
  FOLDER_SYNC_CONSOLE_LIST_LIMIT,
  FolderSyncConsoleStateSchema,
  FolderSyncDescriptionSchema,
  type FolderSyncConsoleState,
  type FolderSyncCounts,
  type FolderSyncDescription,
  type FolderSyncEngineState,
  type FolderSyncHeldDeletes,
  type FolderSyncNotSyncedItem,
  type FolderSyncRecordStatus,
  type SyncExcludedSpace,
  type SyncPage,
} from '@nessie/executor-protocol'

import type { StateSecurityDeps } from '../state-security.js'
import { loadFolderSyncConfig, type FolderSyncConfig } from './config.js'
import { suggestedMainFolder } from './main-folder.js'
import { mapTree } from './path-mapping.js'
import type { RemoteManifest } from './reconcile-model.js'
import { ConflictBook } from './report.js'
import { folderSyncPaths, readStateJson, writeStateJson } from './state-files.js'
import { chooseTeamFolder } from './team-folder.js'

/**
 * What the native console reads (`sync status --json`, plan §5.2): the
 * machine's switch and folder from `config.json`, the engine's last word from
 * `status.json`, and the open rows from `conflicts.json`. The daemon writes the
 * last two; the CLI only reads them, so the console works whether or not the
 * daemon is running and never talks to Nessie itself.
 */

export type FolderSyncStatusFile = {
  version: 1
  state: FolderSyncEngineState
  serverStatus: FolderSyncRecordStatus | null
  manageUrl: string | null
  /** The team's and its organisation's names, as last learned (`team-names.ts`). */
  teamLabel: string | null
  organizationName: string | null
  counts: FolderSyncCounts
  activity: { uploading: number; downloading: number }
  lastReconcileAt: string | null
  heldDeletes: FolderSyncHeldDeletes | null
  excludedSpaces: SyncExcludedSpace[]
  notSynced: FolderSyncNotSyncedItem[]
  updatedAt: string
}

export const EMPTY_COUNTS: FolderSyncCounts = {
  entries: 0, pendingUploads: 0, pendingDownloads: 0, openConflicts: 0,
  waiting: 0, errors: 0, heldDeletes: 0, notSynced: 0,
}

export const emptyStatusFile = (): FolderSyncStatusFile => ({
  version: 1,
  state: 'off',
  serverStatus: null,
  manageUrl: null,
  teamLabel: null,
  organizationName: null,
  counts: EMPTY_COUNTS,
  activity: { uploading: 0, downloading: 0 },
  lastReconcileAt: null,
  heldDeletes: null,
  excludedSpaces: [],
  notSynced: [],
  updatedAt: new Date(0).toISOString(),
})

export const readStatusFile = (stateDir: string): Promise<FolderSyncStatusFile> =>
  readStateJson(folderSyncPaths(stateDir).status, emptyStatusFile())

export const writeStatusFile = (
  stateDir: string, status: FolderSyncStatusFile, security: StateSecurityDeps = {},
): Promise<void> => writeStateJson(folderSyncPaths(stateDir).status, status, security)

/**
 * Everything readable in Nessie that is not on disk, and why: spaces kept out,
 * versions the owner may not see or pages with nothing yet, links found here.
 * Returns the bounded list and the full count.
 */
export const notSyncedItems = (
  manifest: RemoteManifest,
  excludedSpaces: readonly SyncExcludedSpace[],
  links: readonly string[],
): { items: FolderSyncNotSyncedItem[]; count: number } => {
  const mapping = mapTree(manifest.spaces, manifest.pages)
  const all: FolderSyncNotSyncedItem[] = [
    ...excludedSpaces.map((space) => ({ relPath: null, spaceId: space.spaceId, reason: space.reason })),
    ...manifest.pages
      .filter((page): page is SyncPage & { notSyncedReason: NonNullable<SyncPage['notSyncedReason']> } =>
        page.notSyncedReason !== null)
      .map((page) => ({
        relPath: mapping.paths.get(page.id) ?? null, spaceId: page.spaceId, reason: page.notSyncedReason,
      })),
    ...links.map((relPath) => ({ relPath, spaceId: null, reason: 'link' as const })),
  ]
  return { items: all.slice(0, FOLDER_SYNC_CONSOLE_LIST_LIMIT), count: all.length }
}

/**
 * Where this team's files go under `root`: the folder the engine named, or
 * the one it would name now from the names it last learned; null while it
 * knows none.
 */
const teamFolderFor = async (
  config: FolderSyncConfig, status: FolderSyncStatusFile, root: string, executorId: string,
): Promise<string | null> => {
  if (config.teamFolder) return config.teamFolder
  if (!status.teamLabel || !status.organizationName) return null
  return chooseTeamFolder(root, { teamName: status.teamLabel, organizationName: status.organizationName }, executorId)
}

// The menu bar app waits for describe before starting the daemon. Only the
// Documents view needs to discover folders or read the conflict report.
const syncSummary = (config: FolderSyncConfig, status: FolderSyncStatusFile): FolderSyncDescription => {
  const enabled = config.enabled && config.root !== null
  return FolderSyncDescriptionSchema.parse({
    enabled,
    root: config.root,
    // A new sync starts locally. A team disabled in Nessie stays off.
    state: !enabled ? 'off' : config.paused ? 'paused'
      : status.state === 'off' && status.serverStatus !== 'disabled' ? 'starting' : status.state,
    counts: status.counts,
  })
}

export const describeFolderSync = async (stateDir: string): Promise<FolderSyncDescription> =>
  syncSummary(await loadFolderSyncConfig(stateDir), await readStatusFile(stateDir))

/** The console's whole view of one paired team's sync, validated against the shared schema. */
export const readConsoleState = async (
  stateDir: string, executorId: string, home = homedir(),
): Promise<FolderSyncConsoleState> => {
  const paths = folderSyncPaths(stateDir)
  const config = await loadFolderSyncConfig(stateDir)
  const status = await readStatusFile(stateDir)
  const book = await ConflictBook.open(paths.conflicts)
  const defaultRoot = await suggestedMainFolder(stateDir, home)
  return FolderSyncConsoleStateSchema.parse({
    ...syncSummary(config, status),
    executorId,
    // The team folder's name on disk: the console finds a file at root/teamLabel/relPath.
    teamLabel: config.teamFolder,
    teamFolder: await teamFolderFor(config, status, config.root ?? defaultRoot, executorId),
    paused: config.paused,
    defaultRoot,
    trashPath: paths.trash,
    serverStatus: status.serverStatus,
    manageUrl: status.manageUrl,
    activity: status.activity,
    lastReconcileAt: status.lastReconcileAt,
    conflicts: book.consoleRows(),
    heldDeletes: status.heldDeletes,
    notSynced: status.notSynced,
  })
}
