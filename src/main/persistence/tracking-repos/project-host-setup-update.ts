import type { PersistedState } from '../../../shared/orca-profiles/persisted-state-types'
import type {
  ProjectHostSetup,
  ProjectHostSetupUpdateArgs
} from '../../../shared/project/project-types'
import type { Repo } from '../../../shared/repository/repo-types'
import type { RepoUpdatePersistenceOperations } from './repo-update-operations'
import {
  getRepoExecutionHostId,
  parseExecutionHostId,
  type ExecutionHostId
} from '../../../shared/execution-host/execution-host'
import type { ProfileSaveDomains } from '../profile-save-domains'
import { REPO_CATALOG_DOMAINS, WORKTREE_IDENTITY_MIGRATION_DOMAINS } from '../profile-save-domains'
import { relocationRootsFor } from './repo-relocation-roots'
import { relocateRepoPath } from './repo-path-relocation'

export type ProjectHostSetupUpdateOperations = {
  state: PersistedState
  updateRepo: RepoUpdatePersistenceOperations['updateRepo']
  scheduleSave: (domains?: ProfileSaveDomains) => void
  /** Moves one worktree's canonical host-qualified metadata alias; part of a relocation. */
  migrateWorktreeLocator?: (
    state: PersistedState,
    oldWorktreeId: string,
    newWorktreeId: string,
    hostId: ExecutionHostId
  ) => boolean
}

export class ProjectHostSetupPersistenceOperations {
  constructor(private readonly operations: ProjectHostSetupUpdateOperations) {}

  private get state(): PersistedState {
    return this.operations.state
  }

  private updateRepo(
    ...args: Parameters<RepoUpdatePersistenceOperations['updateRepo']>
  ): ReturnType<RepoUpdatePersistenceOperations['updateRepo']> {
    return this.operations.updateRepo(...args)
  }

  private scheduleSave(): void {
    this.operations.scheduleSave()
  }

  updateRepoBackedProjectHostSetup(
    setup: ProjectHostSetup,
    repo: Repo,
    updates: ProjectHostSetupUpdateArgs['updates']
  ): { setup: ProjectHostSetup; repo: Repo } | null {
    if (updates.setupState !== undefined && updates.setupState !== 'ready') {
      throw new Error('Repo-backed project host setups cannot be marked unavailable.')
    }
    if (updates.setupMethod === 'provisioned') {
      throw new Error('Repo-backed project host setups cannot be marked provisioned.')
    }
    const relocatesPath = updates.path !== undefined && updates.path.trim() !== repo.path
    // Only the runtime relocation, which also moves Run and chat links, sends relocationRoots.
    if (relocatesPath && !updates.relocationRoots) {
      throw new Error(
        'Repo-backed project host setup paths can only be moved with `orca project setup-update --path`.'
      )
    }
    // The destination proof and the chat re-link only cover this machine's checkouts.
    if (relocatesPath && parseExecutionHostId(getRepoExecutionHostId(repo))?.kind === 'ssh') {
      throw new Error('Moving the path of a project on an SSH host is not supported.')
    }
    const relocationRoots = relocatesPath
      ? relocationRootsFor(repo, updates.path?.trim() ?? '', {
          newWorktreeBasePath: updates.worktreeBasePath?.trim(),
          roots: updates.relocationRoots
        })
      : []
    const repoUpdates: Parameters<RepoUpdatePersistenceOperations['updateRepo']>[1] = {}
    if (updates.displayName !== undefined) {
      repoUpdates.displayName = updates.displayName
    }
    if (updates.worktreeBasePath !== undefined) {
      repoUpdates.worktreeBasePath = updates.worktreeBasePath
    }
    if (updates.kind !== undefined) {
      repoUpdates.kind = updates.kind
    }
    if (updates.setupMethod !== undefined && updates.setupMethod !== 'legacy-repo') {
      repoUpdates.projectHostSetupMethod = updates.setupMethod
    }
    if (!relocatesPath) {
      const updatedRepo =
        Object.keys(repoUpdates).length > 0 ? this.updateRepo(repo, repoUpdates) : repo
      return updatedRepo ? this.repoBackedResult(setup, updatedRepo) : null
    }
    const relocation = relocateRepoPath(this.state, repo, updates.path ?? '', {
      externalRoots: relocationRoots.slice(1),
      migrateWorktreeLocator: (oldId, newId, hostId) =>
        this.operations.migrateWorktreeLocator?.(this.state, oldId, newId, hostId) ?? false
    })
    try {
      // updateRepo's post-write effects (scan generation, setup sync, save); {} patches nothing.
      const updatedRepo = this.updateRepo(repo, repoUpdates)
      if (!updatedRepo) {
        throw new Error('Repo disappeared during relocation.')
      }
      // Relocation rewrote workspace metadata, lineage, sessions and UI keys, not only repo rows.
      this.operations.scheduleSave([
        ...REPO_CATALOG_DOMAINS,
        ...WORKTREE_IDENTITY_MIGRATION_DOMAINS,
        'automations',
        'automationRuns'
      ])
      return this.repoBackedResult(setup, updatedRepo)
    } catch (error) {
      relocation.rollback()
      throw error
    }
  }

  private repoBackedResult(
    setup: ProjectHostSetup,
    repo: Repo
  ): { setup: ProjectHostSetup; repo: Repo } {
    return {
      setup:
        this.state.projectHostSetups.find(
          (entry) => entry.id === setup.id && entry.hostId === setup.hostId
        ) ?? setup,
      repo
    }
  }

  updateIndependentProjectHostSetup(
    setup: ProjectHostSetup,
    updates: ProjectHostSetupUpdateArgs['updates']
  ): ProjectHostSetup {
    if (updates.displayName !== undefined) {
      setup.displayName = updates.displayName.trim() || setup.displayName
    }
    if (updates.path !== undefined) {
      setup.path = updates.path.trim() || setup.path
    }
    if (updates.worktreeBasePath !== undefined) {
      const worktreeBasePath = updates.worktreeBasePath.trim()
      if (worktreeBasePath) {
        setup.worktreeBasePath = worktreeBasePath
      } else {
        delete setup.worktreeBasePath
      }
    }
    if (updates.kind !== undefined) {
      setup.kind = updates.kind
    }
    if (updates.gitUsername !== undefined) {
      const gitUsername = updates.gitUsername.trim()
      if (gitUsername) {
        setup.gitUsername = gitUsername
      } else {
        delete setup.gitUsername
      }
    }
    if (updates.setupState !== undefined) {
      setup.setupState = updates.setupState
    }
    if (updates.setupMethod !== undefined) {
      setup.setupMethod = updates.setupMethod
    }
    setup.updatedAt = Date.now()
    this.scheduleSave()
    return setup
  }
}
