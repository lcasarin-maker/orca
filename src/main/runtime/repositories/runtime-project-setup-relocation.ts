import { statSync } from 'node:fs'
import { dirname } from 'node:path'
import type {
  ProjectHostSetup,
  ProjectHostSetupUpdateArgs,
  ProjectHostSetupUpdateResult
} from '../../../shared/project/project-types'
import type { Repo } from '../../../shared/repository/repo-types'
import { getRepoExecutionHostId } from '../../../shared/execution-host/execution-host'
import { findProjectHostSetup } from '../../../shared/project/host-setup/project-host-setup-target'
import {
  createRelocationLinks,
  type RelocationStoreAccess
} from './runtime-project-relocation-links'
import type { RuntimeStore } from '../construction/runtime-store-contract'
import { relocationAdmissionFence } from '../relocation-admission-fence'
import {
  blockInterruptedRelocations,
  defaultRelocationIntentDirectory,
  RelocationIntentJournal,
  type RelocationIntent
} from './relocation-intent-journal'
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
    relocate?: (
      worktreeIdMap: ReadonlyMap<string, string>,
      sessionIds: readonly string[]
    ) => Promise<void>
  }
}

type BlockedRelocation = { args: ProjectHostSetupUpdateArgs; relocation: PendingRelocation }

export type PendingRelocation = {
  repoId: string
  oldPath: string
  roots: RelocationRoot[]
  worktreeIdMap: Map<string, string>
  /** The settled chats inspected before the move: the only ones it moves, and the only ones it inverts. */
  chatSessionIds?: string[]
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
  private readonly blocked = new Map<string, BlockedRelocation>()
  private readonly intents: RelocationIntentJournal

  constructor(deps: ProjectSetupRelocationDependencies) {
    // Explicit links win (tests); otherwise they come from the runtime's own stores.
    const links = createRelocationLinks(deps)
    this.deps = {
      ...deps,
      runLinks: deps.runLinks ?? links.runLinks,
      chats: deps.chats ?? links.chats
    }
    this.intents = new RelocationIntentJournal(
      deps.relocationIntentDirectory === undefined
        ? defaultRelocationIntentDirectory()
        : deps.relocationIntentDirectory
    )
    this.rescanIntents()
  }

  /** Rebuilds the fence from the journal; run again after fixing whatever kept it unreadable. */
  rescanIntents(): void {
    blockInterruptedRelocations(this.intents, (repoId, intent) => this.adopt(repoId, intent))
  }

  private adopt(repoId: string, intent: RelocationIntent | null): void {
    if (intent) {
      this.blocked.set(repoId, {
        args: intent.args as ProjectHostSetupUpdateArgs,
        relocation: {
          repoId,
          oldPath: intent.oldPath,
          roots: intent.roots,
          worktreeIdMap: new Map(intent.worktreeIdEntries),
          chatSessionIds: intent.chatSessionIds
        }
      })
    }
  }

  /**
   * Recovers a repo whose journal file cannot be trusted, from an operator-supplied intent that
   * passes the same validation. The repo stays blocked either way; once restored, asking for the
   * old path reverts it. The broken file is quarantined, not deleted.
   */
  restoreIntent(repoId: string, suppliedFile: string): void {
    this.intents.restore(repoId, suppliedFile)
    this.rescanIntents()
  }

  /** Strips caller-supplied relocation roots and, for a repo-backed path change, adds the proven ones. */
  prepare(
    store: RuntimeStore,
    args: ProjectHostSetupUpdateArgs
  ): { args: ProjectHostSetupUpdateArgs; relocation: PendingRelocation | null; repoId?: string } {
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
      return { args: plain, relocation: null, repoId: repo?.id }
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
      repoId: repo.id,
      args: { ...args, updates: { ...updates, relocationRoots: defaultRoots } },
      relocation: {
        repoId: repo.id,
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
    relocation.chatSessionIds = settled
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

  /**
   * The whole move, fenced: no chat or worker is admitted at either id from the safety check until
   * the move is committed or fully reverted. A move that cannot be reverted stays blocked, with its
   * cause, and is recovered by asking for the old path again.
   */
  async update(
    store: RuntimeStore,
    updateProjectHostSetup: NonNullable<RuntimeStore['updateProjectHostSetup']>,
    rawArgs: ProjectHostSetupUpdateArgs,
    apply: (args: ProjectHostSetupUpdateArgs) => Promise<ProjectHostSetupUpdateResult | null>
  ): Promise<ProjectHostSetupUpdateResult | null> {
    const { args, relocation, repoId } = this.prepare(store, rawArgs)
    await this.recoverBlocked(store, updateProjectHostSetup, repoId, rawArgs.updates.path)
    if (!relocation) {
      return apply(args)
    }
    const ids = [...relocation.worktreeIdMap.keys(), ...relocation.worktreeIdMap.values()]
    relocationAdmissionFence.acquire(relocation.repoId, ids)
    try {
      this.intents.writeMove(args, relocation)
      await this.assertSafe(relocation)
      // The inspected chats are now known: a restart reverts exactly those.
      this.intents.writeMove(args, relocation)
      const result = await apply(args)
      if (result?.repo && result.repo.path !== relocation.oldPath) {
        await this.commit(store, updateProjectHostSetup, args, relocation)
      }
      return result
    } finally {
      if (!this.blocked.has(relocation.repoId)) {
        relocationAdmissionFence.release(relocation.repoId)
        this.intents.clear(relocation.repoId)
      }
    }
  }

  /** A blocked repo accepts only the request that recovers it: its old path. */
  private async recoverBlocked(
    store: RuntimeStore,
    updateProjectHostSetup: NonNullable<RuntimeStore['updateProjectHostSetup']>,
    repoId: string | undefined,
    requestedPath: string | undefined
  ): Promise<void> {
    if (!repoId || requestedPath === undefined) {
      return
    }
    const blocked = this.blocked.get(repoId)
    if (!blocked) {
      // A fence with no recorded authority (unreadable journal) cannot be reverted: say why.
      const held = relocationAdmissionFence.get(repoId)
      if (held?.state === 'blocked') {
        throw new Error(`relocation_blocked: ${held.cause}`)
      }
      return
    }
    const { oldPath } = blocked.relocation
    if (requestedPath.trim() !== oldPath) {
      throw new Error(
        `relocation_blocked: ${relocationAdmissionFence.get(repoId)?.cause ?? ''} Request ${oldPath} to recover.`
      )
    }
    const failures = await this.revert(store, updateProjectHostSetup, blocked)
    if (failures.length > 0) {
      throw new AggregateError(failures, `relocation_blocked: recovery of ${oldPath} failed.`)
    }
    this.blocked.delete(repoId)
    relocationAdmissionFence.release(repoId)
    this.intents.clear(repoId)
  }

  /** Run links, chat links, then the durable save; a failure of any step reverts them all. */
  async commit(
    store: RuntimeStore,
    updateProjectHostSetup: NonNullable<RuntimeStore['updateProjectHostSetup']>,
    args: ProjectHostSetupUpdateArgs,
    relocation: PendingRelocation
  ): Promise<void> {
    try {
      this.deps.runLinks?.relocate(relocation.worktreeIdMap)
      await this.deps.chats?.relocate?.(relocation.worktreeIdMap, relocation.chatSessionIds ?? [])
      await store.flushPendingOrThrowAsync?.()
    } catch (error) {
      const failures = await this.revert(store, updateProjectHostSetup, { args, relocation })
      if (failures.length === 0) {
        throw error
      }
      const cause = `Relocation of repo ${relocation.repoId} from ${relocation.oldPath} failed (${String(error)}) and could not be reverted (${failures.map(String).join('; ')}); admissions stay blocked.`
      this.blocked.set(relocation.repoId, { args, relocation })
      relocationAdmissionFence.block(relocation.repoId, cause)
      throw new AggregateError(
        [error, ...failures],
        `relocation_blocked: ${cause} Request ${relocation.oldPath} to recover.`
      )
    }
  }

  /**
   * Puts every store back at the old ids. Each step is idempotent, so a step whose outcome is
   * unknown (failed after its durable commit) is simply inverted too. Returns what still failed.
   */
  private async revert(
    store: RuntimeStore,
    updateProjectHostSetup: NonNullable<RuntimeStore['updateProjectHostSetup']>,
    { args, relocation }: BlockedRelocation
  ): Promise<unknown[]> {
    const failures: unknown[] = []
    const attempt = async (step: () => unknown): Promise<void> => {
      try {
        await step()
      } catch (revertError) {
        failures.push(revertError)
      }
    }
    const inverse = new Map([...relocation.worktreeIdMap].map(([from, to]) => [to, from]))
    await attempt(() => this.deps.chats?.relocate?.(inverse, relocation.chatSessionIds ?? []))
    await attempt(() => this.deps.runLinks?.relocate(inverse))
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
    return failures
  }
}
