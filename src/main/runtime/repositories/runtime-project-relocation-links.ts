import { LOCAL_EXECUTION_HOST_ID } from '../../../shared/execution-host/execution-host'
import type { AgentSessionRecord } from '../../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentSessionRecordStore } from '../agent-session/records/agent-session-record-store'
import { orchestrationReader } from '../orchestration/db/reader-worker/orchestration-reader-client'

export type RelocationLinkDependencies = {
  /** Run/worker-dispatch links in orchestration.db: refuse while workers run, re-point once settled. */
  runLinks?: {
    assertNoLiveWorkers: (worktreeIdMap: ReadonlyMap<string, string>) => Promise<void> | void
    relocate: (worktreeIdMap: ReadonlyMap<string, string>) => Promise<void> | void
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

export type RelocationStoreAccess = {
  notifyWorktreeFolderRenamed: (
    repoId: string,
    oldWorktreeId: string,
    newWorktreeId: string
  ) => void
  /** Where relocation intents survive a restart; defaults beside the profile state. */
  relocationIntentDirectory?: string | null
  getOrchestrationDb?: () => { dbPath: string } | null
  /** The host's chat record store; chats are inspected and re-pointed through its public commands. */
  openAgentSessionRecordStore?: () => Promise<
    Pick<AgentSessionRecordStore, 'listRecords' | 'relocateWorkspaces'>
  >
}

/** Without this signal a running UI reads a re-keyed workspace as deleted and drops its tabs. */
export function announceRelocatedWorktrees(
  host: Pick<RelocationStoreAccess, 'notifyWorktreeFolderRenamed'>,
  repoId: string,
  moves: Iterable<readonly [string, string]>
): void {
  for (const [from, to] of moves) {
    host.notifyWorktreeFolderRenamed(repoId, from, to)
  }
}

const RUNNING_CLAIMS = new Set(['reserved', 'live', 'conflicted'])

/**
 * The runtime's stores that hold workspace ids besides the profile: Run links in orchestration.db
 * and chat links in the agent-session journal (re-keyed by the record store's own command).
 */
export function createRelocationLinks(host: RelocationStoreAccess): RelocationLinkDependencies {
  const open = host.openAgentSessionRecordStore
  return {
    runLinks: {
      assertNoLiveWorkers: async (worktreeIdMap) => {
        const dbPath = host.getOrchestrationDb?.()?.dbPath
        if (dbPath && dbPath !== ':memory:') {
          await orchestrationReader().relocate(dbPath, 'assertNoLiveWorkers', [...worktreeIdMap])
        }
      },
      relocate: async (worktreeIdMap) => {
        const dbPath = host.getOrchestrationDb?.()?.dbPath
        if (dbPath && dbPath !== ':memory:') {
          await orchestrationReader().relocate(dbPath, 'relocate', [...worktreeIdMap])
        }
      }
    },
    // No record source means no view of chats: the controller then refuses the move.
    chats: !open
      ? undefined
      : {
          inspect: async (worktreeIds) => {
            const moved = (await open())
              .listRecords()
              .filter(
                (record) =>
                  record.location.executionHostId === LOCAL_EXECUTION_HOST_ID &&
                  worktreeIds.includes(record.location.workspaceId)
              )
            const running = (record: AgentSessionRecord): boolean =>
              RUNNING_CLAIMS.has(record.lease.claimStatus)
            return {
              running: moved.filter(running).map((record) => record.sessionId),
              settled: moved.filter((record) => !running(record)).map((record) => record.sessionId)
            }
          },
          relocate: async (worktreeIdMap, sessionIds) => {
            await (
              await open()
            ).relocateWorkspaces(LOCAL_EXECUTION_HOST_ID, [...worktreeIdMap], sessionIds)
          }
        }
  }
}
