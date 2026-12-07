import {
  relocationAutomationIds,
  relocateAutomationWorkspaces
} from './repo-relocation-automations'
import type { PersistedState } from '../../../shared/orca-profiles/persisted-state-types'
import type { Repo } from '../../../shared/repository/repo-types'
import {
  getRepoExecutionHostId,
  type ExecutionHostId
} from '../../../shared/execution-host/execution-host'
import {
  isPathInsideOrEqual,
  isRuntimePathAbsolute,
  normalizeRuntimePathForComparison
} from '../../../shared/file-access/cross-platform-path'
import { composeWorktreeId } from '../../../shared/worktree/id'
import { WORKTREE_IDENTITY_MIGRATION_DOMAINS } from '../profile-save-domains'
import { migrateWorktreeIdentity } from './worktree-identity-migration'
import {
  mapPathThrough,
  mapRelocatedWorktreeIds,
  relocationRootsFor,
  trimTrailingSeparators,
  type RelocationRoot
} from './repo-relocation-roots'

// Every top-level slice that relocation (or migrateWorktreeIdentity) writes; the rollback restores exactly these.
const RELOCATED_STATE_KEYS: ReadonlySet<string> = new Set([
  'repos',
  'projectHostSetups',
  ...WORKTREE_IDENTITY_MIGRATION_DOMAINS,
  'automations',
  'automationRuns'
])

export type RepoPathRelocation = {
  repoId: string
  oldPath: string
  newPath: string
  /** Old worktree id -> new worktree id for every workspace under the moved root; empty when nothing moved. */
  worktreeIdMap: ReadonlyMap<string, string>
  /** Restores the pre-relocation state; use it when a later store of the same move fails. Idempotent. */
  rollback: () => void
}

export type RelocateRepoPathOptions = {
  /** Trees that move with the checkout (worktree base, default workspace root). */
  externalRoots?: readonly RelocationRoot[]
  /** Moves the canonical host-qualified metadata alias for one worktree id; true when it moved. */
  migrateWorktreeLocator?: (
    oldWorktreeId: string,
    newWorktreeId: string,
    hostId: ExecutionHostId
  ) => boolean
}

function sameRepoRow(
  row: Pick<Repo, 'id' | 'connectionId' | 'executionHostId'>,
  target: Pick<Repo, 'id' | 'connectionId' | 'executionHostId'>
): boolean {
  return row.id === target.id && getRepoExecutionHostId(row) === getRepoExecutionHostId(target)
}

/** Fails before any write; every rejection leaves `state` untouched. */
function assertRelocationAllowed(
  state: PersistedState,
  repo: Repo,
  newPath: string,
  worktreeIdMap: ReadonlyMap<string, string>
): void {
  if (!isRuntimePathAbsolute(newPath)) {
    throw new Error(`Repo relocation needs an absolute path, got: ${newPath}`)
  }
  if (isPathInsideOrEqual(repo.path, newPath) || isPathInsideOrEqual(newPath, repo.path)) {
    throw new Error('Repo relocation cannot nest the old and new paths inside each other.')
  }
  if (state.repos.some((row) => row.id === repo.id && !sameRepoRow(row, repo))) {
    throw new Error(
      `Repo ${repo.id} is registered on more than one host; relocation would rewrite the wrong host's workspaces.`
    )
  }
  const newKey = normalizeRuntimePathForComparison(newPath)
  const hostId = getRepoExecutionHostId(repo)
  const occupant = state.repos.find(
    (row) =>
      !sameRepoRow(row, repo) &&
      getRepoExecutionHostId(row) === hostId &&
      normalizeRuntimePathForComparison(row.path) === newKey
  )
  if (occupant) {
    throw new Error(`Destination ${newPath} is already registered by repo ${occupant.id}.`)
  }
  const setupOccupant = state.projectHostSetups.find(
    (setup) =>
      setup.repoId !== repo.id &&
      setup.hostId === hostId &&
      setup.path !== '' &&
      normalizeRuntimePathForComparison(setup.path) === newKey
  )
  if (setupOccupant) {
    throw new Error(`Destination ${newPath} is already used by project setup ${setupOccupant.id}.`)
  }
  for (const [oldId, newId] of worktreeIdMap) {
    if (newId !== oldId && newId in state.worktreeMeta) {
      throw new Error(`Destination workspace ${newId} already has metadata.`)
    }
  }
}

/**
 * Rebinds a registered repo to a moved checkout while keeping its repo ID, project, and every
 * workspace identity (meta, lineage, sessions, UI maps). Validation runs before any write; a failure
 * midway restores all touched slices. The caller persists, and may call `rollback()` until then.
 * Reversing a relocation is relocating back to `oldPath`.
 */
export function relocateRepoPath(
  state: PersistedState,
  target: Pick<Repo, 'id' | 'connectionId' | 'executionHostId'>,
  requestedPath: string,
  options: RelocateRepoPathOptions = {}
): RepoPathRelocation {
  const repo = state.repos.find((row) => sameRepoRow(row, target))
  if (!repo) {
    throw new Error(`Repo not found for relocation: ${target.id}`)
  }
  const oldPath = repo.path
  const newPath = trimTrailingSeparators(requestedPath.trim())
  if (normalizeRuntimePathForComparison(newPath) === normalizeRuntimePathForComparison(oldPath)) {
    return {
      repoId: repo.id,
      oldPath,
      newPath: oldPath,
      worktreeIdMap: new Map(),
      rollback: () => {}
    }
  }

  const roots = relocationRootsFor(repo, newPath, { roots: options.externalRoots })
  const mapPath = mapPathThrough(roots)
  const sessions = [state.workspaceSession, ...Object.values(state.workspaceSessionsByHostId ?? {})]
  const worktreeIdMap = mapRelocatedWorktreeIds(
    [
      composeWorktreeId(repo.id, oldPath),
      ...Object.keys(state.worktreeMeta),
      ...relocationAutomationIds(repo, state.automations ?? [], state.automationRuns ?? []),
      ...sessions.flatMap((session) => Object.keys(session?.tabsByWorktree ?? {}))
    ],
    repo.id,
    roots
  )
  assertRelocationAllowed(state, repo, newPath, worktreeIdMap)

  const backup = new Map<string, unknown>(
    Object.entries(state)
      .filter(([key]) => RELOCATED_STATE_KEYS.has(key))
      .map(([key, value]) => [key, structuredClone(value)])
  )
  const rollback = (): void => {
    for (const key of RELOCATED_STATE_KEYS) {
      if (backup.has(key)) {
        Object.assign(state, { [key]: structuredClone(backup.get(key)) })
      } else {
        Reflect.deleteProperty(state, key)
      }
    }
  }
  try {
    repo.path = newPath
    if (repo.folderUpgradeGitRootPath) {
      repo.folderUpgradeGitRootPath = mapPath(repo.folderUpgradeGitRootPath)
    }
    if (repo.worktreeBasePath && isRuntimePathAbsolute(repo.worktreeBasePath)) {
      repo.worktreeBasePath = mapPath(repo.worktreeBasePath)
    }
    if (repo.externalWorktreeInboxBaselinePaths) {
      repo.externalWorktreeInboxBaselinePaths = repo.externalWorktreeInboxBaselinePaths.map(mapPath)
    }
    if (repo.importedExternalWorktreePaths) {
      repo.importedExternalWorktreePaths = repo.importedExternalWorktreePaths.map(mapPath)
    }
    const hostId = getRepoExecutionHostId(repo)
    const now = Date.now()
    for (const setup of state.projectHostSetups) {
      if (setup.repoId === repo.id && setup.hostId === hostId) {
        setup.path = newPath
        setup.updatedAt = now
      }
    }
    const movedAutomations = relocateAutomationWorkspaces(
      repo,
      state.automations ?? [],
      state.automationRuns ?? [],
      worktreeIdMap,
      mapPath
    )
    state.automations = movedAutomations.automations
    state.automationRuns = movedAutomations.runs
    for (const [oldId, newId] of worktreeIdMap) {
      migrateWorktreeIdentity(state, oldId, newId)
      options.migrateWorktreeLocator?.(oldId, newId, hostId)
      const priorIds = state.worktreeMeta[newId]?.priorWorktreeIds
      if (priorIds?.includes(newId)) {
        // Relocating back must not leave an id listed as its own predecessor.
        state.worktreeMeta[newId].priorWorktreeIds = priorIds.filter((id) => id !== newId)
      }
    }
  } catch (error) {
    rollback()
    throw error
  }
  return { repoId: repo.id, oldPath, newPath, worktreeIdMap, rollback }
}
