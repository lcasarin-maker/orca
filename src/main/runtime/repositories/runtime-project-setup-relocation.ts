import { statSync } from 'node:fs'
import { dirname } from 'node:path'
import type {
  ProjectHostSetup,
  ProjectHostSetupUpdateArgs
} from '../../../shared/project/project-types'
import type { Repo } from '../../../shared/repository/repo-types'
import { getRepoExecutionHostId } from '../../../shared/execution-host/execution-host'
import { findProjectHostSetup } from '../../../shared/project/host-setup/project-host-setup-target'
import {
  createRelocationLinks,
  type RelocationStoreAccess
} from './runtime-project-relocation-links'
import type { RuntimeStore } from '../construction/runtime-store-contract'
import { readAllWorktreeMetaForRepo } from '../../persistence/host-qualified-worktree-meta'
import {
  mapRelocatedWorktreeIds,
  relocationRootsFor,
  withTrustedRelocationRevert,
  type RelocationRoot
} from '../../persistence/tracking-repos/repo-relocation-roots'
import {
  computeWorktreePath,
  getWorktreePathSettings,
  hasRepoWorktreeBasePath
} from '../../ipc/worktrees/paths/worktree-logic'
import { getWorktreeMirrorDistro } from '../../workspaces/execution-host/project-runtime-git-options'

export type RelocationLinkDependencies = {
  /** Run/worker-dispatch links in orchestration.db: refuse while workers run, re-point once settled. */
  runLinks?: {
    assertNoLiveWorkers: (worktreeIdMap: ReadonlyMap<string, string>) => void
    relocate: (worktreeIdMap: ReadonlyMap<string, string>) => void
  }
  /**
   * Chat sessions recorded against workspaces: `inspect` splits running from settled ones, and
   * `relocate` re-points settled links to the new workspace ids keeping each session id. Without
   * `relocate`, a settled chat cannot be preserved and the move is refused.
   */
  chats?: {
    inspect: (worktreeIds: readonly string[]) => Promise<{ running: string[]; settled: string[] }>
    relocate?: (worktreeIdMap: ReadonlyMap<string, string>) => Promise<void>
  }
}

export type PendingRelocation = {
  oldPath: string
  roots: RelocationRoot[]
  worktreeIdMap: Map<string, string>
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

type ProjectSetupRelocationDependencies = RelocationLinkDependencies &
  RelocationStoreAccess & {
    listSetups: () => ProjectHostSetup[]
    listRepos: () => Repo[]
    invalidateResolvedWorktrees: () => void
    notifyReposChanged: () => void
  }

/** Moves a repo-backed setup to a relocated checkout: profile, Run links and chat links together. */
export class ProjectSetupRelocation {
  private readonly deps: ProjectSetupRelocationDependencies

  constructor(deps: ProjectSetupRelocationDependencies) {
    // Explicit links win (tests); otherwise they come from the runtime's own stores.
    const links = createRelocationLinks(deps)
    this.deps = {
      ...deps,
      runLinks: deps.runLinks ?? links.runLinks,
      chats: deps.chats ?? links.chats
    }
  }

  /** Strips caller-supplied relocation roots and, for a repo-backed path change, adds the proven ones. */
  prepare(
    store: RuntimeStore,
    args: ProjectHostSetupUpdateArgs
  ): { args: ProjectHostSetupUpdateArgs; relocation: PendingRelocation | null } {
    const { relocationRoots: _callerRoots, ...updates } = args.updates
    const plain = { ...args, updates }
    const newPath = updates.path?.trim()
    const setup = findProjectHostSetup(this.deps.listSetups(), args)
    const repo = setup?.repoId
      ? this.deps
          .listRepos()
          .find(
            (entry) => entry.id === setup.repoId && getRepoExecutionHostId(entry) === setup.hostId
          )
      : undefined
    if (!repo || !newPath || newPath === repo.path) {
      return { args: plain, relocation: null }
    }
    // Default-layout workspaces move with the checkout only when the disk shows that they did.
    const defaultRoots: RelocationRoot[] = []
    if (!repo.connectionId && !hasRepoWorktreeBasePath(repo) && store.getSettings) {
      const settings = store.getSettings()
      const distro = getWorktreeMirrorDistro(store, repo)
      // The repo's own workspace folder: `<root>/<repo name>` when nested, else the shared root.
      const folderOf = (path: string, repoForPath: Repo): string =>
        dirname(
          computeWorktreePath(
            'workspace',
            path,
            getWorktreePathSettings(repoForPath, settings, distro)
          )
        )
      const oldRoot = folderOf(repo.path, repo)
      const newRoot = folderOf(newPath, { ...repo, path: newPath })
      if (oldRoot !== newRoot && !isExistingDirectory(oldRoot) && isExistingDirectory(newRoot)) {
        defaultRoots.push({ from: oldRoot, to: newRoot })
      }
    }
    const roots = relocationRootsFor(repo, newPath, {
      newWorktreeBasePath: updates.worktreeBasePath?.trim(),
      roots: defaultRoots
    })
    const ids = Object.keys(readAllWorktreeMetaForRepo(store, repo))
    return {
      args: { ...args, updates: { ...updates, relocationRoots: defaultRoots } },
      relocation: {
        oldPath: repo.path,
        roots,
        worktreeIdMap: mapRelocatedWorktreeIds(ids, repo.id, roots)
      }
    }
  }

  /** Refusals that leave profile and Run links untouched. */
  async assertSafe(relocation: PendingRelocation): Promise<void> {
    this.deps.runLinks?.assertNoLiveWorkers(relocation.worktreeIdMap)
    if (!this.deps.chats) {
      // Fail closed: without the chat journal's view, a move could orphan chat links unseen.
      throw new Error(
        'Repo relocation refused: this runtime cannot inspect chat sessions in the moved workspaces.'
      )
    }
    const { running, settled } = await this.deps.chats.inspect([...relocation.worktreeIdMap.keys()])
    if (running.length > 0) {
      throw new Error(
        `Repo relocation refused: chat sessions still running in the moved workspaces (${running.join(', ')}).`
      )
    }
    if (settled.length > 0 && !this.deps.chats.relocate) {
      throw new Error(
        `Repo relocation refused: ${settled.length} settled chat session(s) would lose their workspace link and this runtime cannot re-point them.`
      )
    }
  }

  /** Run links, then durable save; any failure puts registry and Run links back and rethrows. */
  async commit(
    store: RuntimeStore,
    updateProjectHostSetup: NonNullable<RuntimeStore['updateProjectHostSetup']>,
    args: ProjectHostSetupUpdateArgs,
    relocation: PendingRelocation
  ): Promise<void> {
    let runLinksMoved = false
    let chatLinksMoved = false
    try {
      this.deps.runLinks?.relocate(relocation.worktreeIdMap)
      runLinksMoved = true
      await this.deps.chats?.relocate?.(relocation.worktreeIdMap)
      chatLinksMoved = true
      await store.flushPendingOrThrowAsync?.()
    } catch (error) {
      const failures: unknown[] = []
      const attempt = async (step: () => unknown): Promise<void> => {
        try {
          await step()
        } catch (revertError) {
          failures.push(revertError)
        }
      }
      const inverse = new Map([...relocation.worktreeIdMap].map(([from, to]) => [to, from]))
      if (chatLinksMoved) {
        await attempt(() => this.deps.chats?.relocate?.(inverse))
      }
      if (runLinksMoved) {
        await attempt(() => this.deps.runLinks?.relocate(inverse))
      }
      await attempt(() =>
        withTrustedRelocationRevert(() =>
          updateProjectHostSetup({
            ...args,
            updates: {
              path: relocation.oldPath,
              relocationRoots: relocation.roots
                .slice(1)
                .map(({ from, to }) => ({ from: to, to: from }))
            }
          })
        )
      )
      await attempt(() => store.flushPendingOrThrowAsync?.())
      this.deps.invalidateResolvedWorktrees()
      this.deps.notifyReposChanged()
      throw failures.length === 0
        ? error
        : new AggregateError(
            [error, ...failures],
            'Repo relocation failed and could not be fully reverted; restart Orca and re-check the project path.'
          )
    }
  }
}
