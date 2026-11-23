import type Database from '../../sqlite/sync-database'
import { LOCAL_EXECUTION_HOST_ID } from '../../../shared/execution-host/execution-host'
import type { AgentSessionRecord } from '../../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentSessionRecordStore } from '../agent-session/records/agent-session-record-store'
import {
  assertNoLiveWorkersInRelocation,
  relocateOrchestrationHistoryOnConnection
} from '../../persistence/tracking-repos/repo-orchestration-relocation'
import type { RelocationLinkDependencies } from './runtime-project-setup-relocation'

export type RelocationStoreAccess = {
  /** Where relocation intents survive a restart; defaults beside the profile state. */
  relocationIntentDirectory?: string | null
  getOrchestrationDb?: () => { db: Database } | null
  /** The host's chat record store; chats are inspected and re-pointed through its public commands. */
  openAgentSessionRecordStore?: () => Promise<
    Pick<AgentSessionRecordStore, 'listRecords' | 'relocateWorkspaces'>
  >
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
      assertNoLiveWorkers: (worktreeIdMap) => {
        const orchestration = host.getOrchestrationDb?.()
        if (orchestration) {
          assertNoLiveWorkersInRelocation(orchestration.db, { worktreeIdMap })
        }
      },
      relocate: (worktreeIdMap) => {
        const orchestration = host.getOrchestrationDb?.()
        if (orchestration) {
          relocateOrchestrationHistoryOnConnection(orchestration.db, { worktreeIdMap })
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
