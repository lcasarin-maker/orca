import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import type { AgentSessionStoreState } from './agent-session-store-state'

export type AgentSessionWorkspaceRelocation = {
  kind: 'relocate-workspaces'
  executionHostId: ExecutionHostId
  /** [old workspace id, new workspace id] pairs. */
  moves: readonly (readonly [string, string])[]
  /** Move only these chats (what the caller inspected); absent moves every chat found there. */
  sessionIds?: readonly string[]
}

export type RelocatedAgentSession = { sessionId: string; workspaceId: string }

const RUNNING_CLAIMS = new Set(['reserved', 'live', 'conflicted'])

/** Every workspace id the command reads: sources to move and destinations to prove free. */
export function agentSessionRelocationWorkspaceIds(
  command: AgentSessionWorkspaceRelocation
): string[] {
  return command.moves.flat()
}

/**
 * Re-points the workspace link of settled chats. Only `location.workspaceId` changes: the record
 * keeps its sessionId, lease, provider chain and timestamps. Refuses, changing nothing, while a
 * chat in a moved workspace holds a live claim or a destination id already holds another chat.
 * Idempotent: a chat already at its new id is not in the source set, so a repeat moves nothing.
 */
export function relocateAgentSessionWorkspaces(
  state: AgentSessionStoreState,
  command: AgentSessionWorkspaceRelocation
): RelocatedAgentSession[] {
  const moves = new Map(command.moves)
  const targets = new Set(moves.values())
  const moving = [...state.records.values()].filter(
    (record) =>
      record.location.executionHostId === command.executionHostId &&
      moves.has(record.location.workspaceId) &&
      (command.sessionIds === undefined || command.sessionIds.includes(record.sessionId))
  )
  for (const record of moving) {
    if (RUNNING_CLAIMS.has(record.lease.claimStatus)) {
      throw new Error(`agent_session_relocation_running:${record.sessionId}`)
    }
  }
  const movingIds = new Set(moving.map((record) => record.sessionId))
  const occupant = [...state.records.values()].find(
    (record) =>
      record.location.executionHostId === command.executionHostId &&
      targets.has(record.location.workspaceId) &&
      !movingIds.has(record.sessionId)
  )
  if (occupant && moving.length > 0) {
    throw new Error(`agent_session_relocation_destination_occupied:${occupant.sessionId}`)
  }
  const moved: RelocatedAgentSession[] = []
  for (const record of moving) {
    const workspaceId = moves.get(record.location.workspaceId) ?? record.location.workspaceId
    state.records.set(record.sessionId, {
      ...record,
      location: { ...record.location, workspaceId }
    })
    moved.push({ sessionId: record.sessionId, workspaceId })
  }
  return moved
}
