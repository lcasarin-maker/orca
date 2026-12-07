import { assertRelocationSafe } from './runtime-project-relocation-admission'
import { relocationAutomationIds } from '../../persistence/tracking-repos/repo-relocation-automations'
import { access } from 'node:fs/promises'
import type {
  ProjectHostSetup,
  ProjectHostSetupUpdateArgs,
  ProjectHostSetupUpdateResult
} from '../../../shared/project/project-types'
import type { Repo } from '../../../shared/repository/repo-types'
import { getRepoExecutionHostId } from '../../../shared/execution-host/execution-host'
import { findProjectHostSetup } from '../../../shared/project/host-setup/project-host-setup-target'
import { composeWorktreeId } from '../../../shared/worktree/id'
import {
  announceRelocatedWorktrees,
  createRelocationLinks,
  type RelocationLinkDependencies,
  type RelocationStoreAccess
} from './runtime-project-relocation-links'
import { defaultWorkspaceRelocationRoots } from './runtime-project-relocation-default-roots'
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
  assertLocalRelocationDestination,
  listLinkedWorktreeLocations,
  type LinkedWorktreeLocation
} from '../../persistence/tracking-repos/repo-relocation-destination'
import {
  mapRelocatedWorktreeIds,
  relocationRootsFor,
  withTrustedRelocationRevert,
  type RelocationRoot
} from '../../persistence/tracking-repos/repo-relocation-roots'

export type { RelocationLinkDependencies }

type BlockedRelocation = { args: ProjectHostSetupUpdateArgs; relocation: PendingRelocation }

export type PendingRelocation = {
  repoId: string
  oldPath: string
  roots: RelocationRoot[]
  worktreeIdMap: Map<string, string>
  /** The settled chats inspected before the move: the only ones it moves, and the only ones it inverts. */
  chatSessionIds?: string[]
}

export type ProjectSetupRelocationDependencies = RelocationLinkDependencies &
  RelocationStoreAccess & {
    listSetups: () => ProjectHostSetup[]
    listRepos: () => Repo[]
    countLiveTerminalsForRepo: (repo: Repo) => number
    invalidateResolvedWorktrees: () => void
    notifyReposChanged: () => void
  }

/** Moves a repo-backed setup to a relocated checkout: profile, Run links and chat links together. */
export class ProjectSetupRelocation {
  private readonly deps: ProjectSetupRelocationDependencies
  private readonly blocked = new Map<string, BlockedRelocation>()
  private readonly intents: RelocationIntentJournal
  private intentsReady?: Promise<void>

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
  }

  whenIntentsReady(): Promise<void> {
    return this.intentsReady ?? this.rescanIntents()
  }

  private rescanIntents(): Promise<void> {
    this.intentsReady = blockInterruptedRelocations(this.intents, (repoId, intent) =>
      this.adopt(repoId, intent)
    )
    return this.intentsReady
  }

  private adopt(repoId: string, intent: RelocationIntent | null): void {
    if (!intent) {
      return
    }
    const { oldPath, roots, chatSessionIds } = intent
    const worktreeIdMap = new Map(intent.worktreeIdEntries)
    const relocation = { repoId, oldPath, roots, worktreeIdMap, chatSessionIds }
    this.blocked.set(repoId, { args: intent.args, relocation })
  }

  /** Strips caller-supplied relocation roots and, for a repo-backed path change, adds the proven ones. */
  async prepare(
    store: RuntimeStore,
    args: ProjectHostSetupUpdateArgs
  ): Promise<{
    args: ProjectHostSetupUpdateArgs
    relocation: PendingRelocation | null
    repoId?: string
    repo?: Repo
    newPath?: string
    linked?: LinkedWorktreeLocation[]
  }> {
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
    const defaultRoots = await defaultWorkspaceRelocationRoots(store, repo, newPath)
    const roots = relocationRootsFor(repo, newPath, {
      newWorktreeBasePath: updates.worktreeBasePath?.trim(),
      roots: defaultRoots
    })
    const worktreeMeta = readAllWorktreeMetaForRepo(store, repo)
    // The main workspace can hold chats and Run links before it has any saved metadata.
    if (!store.listAutomations || !store.listAutomationRuns) {
      throw new Error('Repo relocation refused: automation records cannot be inspected.')
    }
    const ids = [
      composeWorktreeId(repo.id, repo.path),
      ...Object.keys(worktreeMeta),
      ...relocationAutomationIds(repo, store.listAutomations(), store.listAutomationRuns())
    ]
    return {
      repoId: repo.id,
      repo,
      newPath,
      linked: listLinkedWorktreeLocations({ worktreeMeta }, repo, roots),
      args: { ...args, updates: { ...updates, relocationRoots: defaultRoots } },
      relocation: {
        repoId: repo.id,
        oldPath: repo.path,
        roots,
        worktreeIdMap: mapRelocatedWorktreeIds(ids, repo.id, roots)
      }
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
    await this.whenIntentsReady()
    const { args, relocation, repoId, repo, newPath, linked } = await this.prepare(store, rawArgs)
    const recovered = await this.recoverBlocked(
      store,
      updateProjectHostSetup,
      repoId,
      rawArgs.updates.path
    )
    if (!relocation || recovered || !repo || !newPath) {
      return apply(args)
    }
    const ids = [...relocation.worktreeIdMap.keys(), ...relocation.worktreeIdMap.values()]
    relocationAdmissionFence.acquire(relocation.repoId, ids)
    try {
      await this.intents.writeMove(args, relocation)
      await assertRelocationSafe(this.deps, relocation, store)
      await assertLocalRelocationDestination(repo, newPath, linked ?? [])
      // The inspected chats are now known: a restart reverts exactly those.
      await this.intents.writeMove(args, relocation)
      const result = await apply(args)
      if (result?.repo && result.repo.path !== relocation.oldPath) {
        await this.commit(store, updateProjectHostSetup, args, relocation)
        announceRelocatedWorktrees(this.deps, relocation.repoId, relocation.worktreeIdMap)
      }
      return result
    } finally {
      if (!this.blocked.has(relocation.repoId)) {
        relocationAdmissionFence.release(relocation.repoId)
        await this.intents.clear(relocation.repoId)
      }
    }
  }

  /** A blocked repo accepts only the request that recovers it: its old path. */
  private async recoverBlocked(
    store: RuntimeStore,
    updateProjectHostSetup: NonNullable<RuntimeStore['updateProjectHostSetup']>,
    repoId: string | undefined,
    requestedPath: string | undefined
  ): Promise<boolean> {
    if (!repoId || requestedPath === undefined) {
      return false
    }
    let blocked = this.blocked.get(repoId)
    const inbox = this.intents.inboxFile(repoId)
    if (
      !blocked &&
      inbox &&
      (await access(inbox).then(
        () => true,
        () => false
      ))
    ) {
      // The operator's validated copy in the journal's restore folder is the recovery request.
      await this.intents.restore(repoId, inbox)
      await this.intents.retireInbox(repoId)
      await this.rescanIntents()
      blocked = this.blocked.get(repoId)
    }
    if (!blocked) {
      // A fence with no recorded authority (unreadable journal) cannot be reverted: say why.
      const held = relocationAdmissionFence.get(repoId)
      if (held?.state === 'blocked') {
        throw new Error(`relocation_blocked: ${held.cause}`)
      }
      return false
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
    const restored = [...blocked.relocation.worktreeIdMap].map(([from, to]) => [to, from] as const)
    announceRelocatedWorktrees(this.deps, repoId, restored)
    this.blocked.delete(repoId)
    relocationAdmissionFence.release(repoId)
    await this.intents.clear(repoId)
    return true
  }

  /** Run links, chat links, then the durable save; a failure of any step reverts them all. */
  async commit(
    store: RuntimeStore,
    updateProjectHostSetup: NonNullable<RuntimeStore['updateProjectHostSetup']>,
    args: ProjectHostSetupUpdateArgs,
    relocation: PendingRelocation
  ): Promise<void> {
    try {
      await this.deps.runLinks?.relocate(relocation.worktreeIdMap)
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
