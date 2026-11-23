import type Database from '../../sqlite/sync-database'
import { LOCAL_EXECUTION_HOST_ID } from '../../../shared/execution-host/execution-host'
import type { AgentSessionRecord } from '../../../shared/agent-session/lifecycle/agent-session-record'
import {
  assertNoLiveWorkersInRelocation,
  relocateOrchestrationHistoryOnConnection
} from '../../persistence/tracking-repos/repo-orchestration-relocation'
import type { RelocationLinkDependencies } from './runtime-project-setup-relocation'

export type RelocationStoreAccess = {
  getOrchestrationDb?: () => { db: Database } | null
  listAgentSessionRecords?: () => Promise<readonly AgentSessionRecord[]>
}

const RUNNING_CLAIMS = new Set(['reserved', 'live', 'conflicted'])

/**
 * The runtime's stores that hold workspace ids besides the profile. Chat links are inspected but
 * not re-pointed: the chat journal has no re-key command yet, so a settled chat refuses the move.
 */
export function createRelocationLinks(host: RelocationStoreAccess): RelocationLinkDependencies {
  const listRecords = host.listAgentSessionRecords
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
    chats: !listRecords
      ? undefined
      : {
          inspect: async (worktreeIds) => {
            const moved = (await listRecords()).filter(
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
          }
        }
  }
}
