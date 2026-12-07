import type Database from '../../sqlite/sync-database'
import { journalChatBusy } from './journal-forgotten-chats'
import type { RelocatedAgentSession } from '../../runtime/agent-session/records/agent-session-workspace-relocation'

const isRelocatedSession = (value: unknown): value is RelocatedAgentSession =>
  typeof value === 'object' &&
  value !== null &&
  'sessionId' in value &&
  typeof value.sessionId === 'string' &&
  'workspaceId' in value &&
  typeof value.workspaceId === 'string'

/**
 * Re-points the journal's workspace link (`journal_chat_state.workspace_id`, which journal writes
 * and forks check against the chat's identity) for chats whose record just moved, leaving every
 * transcript row byte-identical. Throws, rolling the whole transaction back, while the journal
 * shows the chat in use: a fork holds it or input is pending.
 * `journal_sessions` belongs to the retained legacy source file and is not part of this database.
 */
export function relocateJournalWorkspaceLinks(db: Database.Database, moved: unknown): void {
  if (!Array.isArray(moved) || !moved.every(isRelocatedSession)) {
    throw new Error('agent_session_relocation_invalid')
  }
  const chatLink = db.prepare('UPDATE journal_chat_state SET workspace_id=? WHERE session_id=?')
  for (const { sessionId, workspaceId } of moved) {
    // Only pending input or a fork counts: past activity does not make a settled chat busy.
    if (journalChatBusy(db, sessionId, Number.POSITIVE_INFINITY)) {
      throw new Error(`agent_session_relocation_busy:${sessionId}`)
    }
    chatLink.run(workspaceId, sessionId)
  }
}
