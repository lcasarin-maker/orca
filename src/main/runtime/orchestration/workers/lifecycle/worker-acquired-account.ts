import type { AgentSessionRecord } from '../../../../../shared/agent-session/lifecycle/agent-session-record'
import { acquiredAgentSessionAccount } from '../../../../../shared/agent-session/lifecycle/accounts/agent-session-acquired-account'
import { getStructuredAgentSessionHost } from '../../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  readAgentSessionRecordStore,
  resolveLineageRunningSession
} from '../../addressing/session-lineage/structured-session-lineage'
import type { OrchestrationDb } from '../../db/orchestration-db'
import { chatAssigneeSessionId } from './chat-assignee'
import { isStructuredWorkerHandle } from '../../../../../shared/orchestration/workers/structured-worker-handle'
import { resolveStructuredWorkerIdentity } from '../../terminal-authority/structured-sessions/structured-worker-authority'
import { sessionIdFromStructuredWorkerIncarnation } from '../../terminal-authority/structured-sessions/structured-worker-identity'

export function workerAcquiredAccount(
  worker: {
    agentTerminalHandle: string | null
    resource?: { process_incarnation: string | null } | null
  },
  db: OrchestrationDb
) {
  const sessionId =
    chatAssigneeSessionId(worker.agentTerminalHandle) ??
    (isStructuredWorkerHandle(worker.agentTerminalHandle)
      ? (sessionIdFromStructuredWorkerIncarnation(worker.resource?.process_incarnation) ??
        resolveStructuredWorkerIdentity(worker.agentTerminalHandle, db)?.sessionId)
      : undefined)
  const host = getStructuredAgentSessionHost()
  if (!sessionId || !host) {
    return undefined
  }
  const session = resolveLineageRunningSession(readAgentSessionRecordStore(), sessionId)
  if (session.kind !== 'here') {
    return undefined
  }
  const record = host.deps.store.getRecord(session.sessionId)
  if (!record) {
    return undefined
  }
  return validatedWorkerAccount(record, host.deps.store.hostId)
}

export function validatedWorkerAccount(record: AgentSessionRecord, hostId: string) {
  const acquired = acquiredAgentSessionAccount(record, hostId)
  if (!acquired || acquired.recipe.route !== 'managed') {
    return undefined
  }
  return { provider: record.provider, accountId: acquired.recipe.accountId }
}

export function workerAcquiredAccountForDispatch(
  db: OrchestrationDb,
  dispatchId: string,
  handle: string | null
) {
  const row = db.listWorkerTerminalResources({ dispatchIds: [dispatchId], limit: 1 })[0]
  return workerAcquiredAccount(row ?? { agentTerminalHandle: handle }, db)
}
