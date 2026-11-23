import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openJournalDatabase } from '../../../native-chat/agent-session-journal/database/journal-database'
import { journalDatabasePath } from '../../../native-chat/agent-session-journal/database/journal-host-database'
import { openJournalLegacySource } from '../../../native-chat/agent-session-journal/database/journal-legacy-source'
import { publishJournalSessionEpoch } from '../../../native-chat/agent-session-journal/durable-rows/journal-row-table'
import { agentSessionRecordFixture } from '../../../native-chat/testing/agent-session-record-test-fixture'
import {
  closeTestAgentSessionRecordStores,
  openTestAgentSessionRecordStore
} from './agent-session-record-store-test-harness'
import {
  storedTestAgentSessionRecord,
  withTestAgentSessionDatabase
} from './agent-session-record-store-persistence.test-fixture'

const OLD_ID = 'repo-1::/work/old-name'
const NEW_ID = 'repo-1::/work/new-name'
const SESSION = 'legacy-chat'

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'orca-legacy-relocation-'))
})
afterEach(async () => {
  await closeTestAgentSessionRecordStores()
  await rm(directory, { recursive: true, force: true })
})

/** The original journal file an older Orca wrote: one settled chat with a transcript still in it. */
function writeLegacyProfile(): void {
  const { db } = openJournalDatabase(journalDatabasePath(directory))
  try {
    publishJournalSessionEpoch(db, { sessionId: SESSION, workspaceId: OLD_ID }, 'epoch-1')
    const row = db.prepare(
      'INSERT INTO journal_rows (session_id, epoch, seq, ts, row_json) VALUES (?, ?, ?, ?, ?)'
    )
    row.run(SESSION, 'epoch-1', 1, 1, '{"kind":"user","text":"hello  world"}')
    row.run(SESSION, 'epoch-1', 2, 2, '{"kind":"assistant","text":"unicode é ✓"}')
    const record = storedTestAgentSessionRecord(
      agentSessionRecordFixture({
        sessionId: SESSION,
        location: { workspaceId: OLD_ID, workspaceKind: 'git-worktree' }
      })
    )
    db.prepare('INSERT INTO agent_session_records VALUES(?,?)').run(SESSION, JSON.stringify(record))
    db.pragma('wal_checkpoint(TRUNCATE)')
  } finally {
    db.close()
  }
}

/**
 * The legacy database file as bytes, plus whether its write-ahead log holds anything: opening a
 * WAL database read-only may create empty sidecars, but never content.
 */
function legacyBytes(): { file: string; walBytes: number } {
  const path = journalDatabasePath(directory)
  const wal = `${path}-wal`
  return {
    file: createHash('sha256').update(readFileSync(path)).digest('hex'),
    walBytes: existsSync(wal) ? statSync(wal).size : 0
  }
}

function legacyTranscript(): { workspace: string; rows: string } {
  const source = openJournalLegacySource(journalDatabasePath(directory))
  try {
    return {
      workspace: String(
        source.prepare('SELECT workspace_id FROM journal_sessions WHERE session_id=?').get(SESSION)
          ?.workspace_id
      ),
      rows: createHash('sha256')
        .update(
          JSON.stringify(
            source
              .prepare('SELECT * FROM journal_rows WHERE session_id=? ORDER BY seq')
              .all(SESSION)
          )
        )
        .digest('hex')
    }
  } finally {
    source.close()
  }
}

const chatState = (): Promise<Record<string, unknown> | undefined> =>
  withTestAgentSessionDatabase(directory, (db) =>
    db.prepare('SELECT * FROM journal_chat_state WHERE session_id=?').get(SESSION)
  )

describe('relocating a chat that still lives in the legacy journal', () => {
  it('re-keys the adopted chat without writing the legacy source, and survives reopen and the inverse', async () => {
    writeLegacyProfile()
    const sourceBefore = legacyBytes()
    const transcriptBefore = legacyTranscript()
    expect(transcriptBefore.workspace).toBe(OLD_ID)

    let store = await openTestAgentSessionRecordStore(directory)
    expect(store.getRecord(SESSION)?.location.workspaceId).toBe(OLD_ID)
    const stateBefore = await chatState()
    expect(stateBefore?.workspace_id).toBe(OLD_ID)
    expect(stateBefore?.epoch ?? null).toBeNull()

    await expect(store.relocateWorkspaces('local', [[OLD_ID, NEW_ID]])).resolves.toEqual([
      { sessionId: SESSION, workspaceId: NEW_ID }
    ])
    await closeTestAgentSessionRecordStores()
    store = await openTestAgentSessionRecordStore(directory)

    expect(store.getRecord(SESSION)?.location.workspaceId).toBe(NEW_ID)
    expect(
      store.listWorkspaceSessions({ ...store.getRecord(SESSION)!.location }).sessionIds
    ).toEqual([SESSION])
    // Only the link moved: every other catalog column is the one the import wrote.
    expect(await chatState()).toEqual({ ...stateBefore, workspace_id: NEW_ID })
    // The legacy source is read, never written: bytes, workspace link and transcript are as found.
    expect(legacyBytes()).toEqual(sourceBefore)
    expect(legacyTranscript()).toEqual(transcriptBefore)

    await store.relocateWorkspaces('local', [[NEW_ID, OLD_ID]])
    expect(store.getRecord(SESSION)?.location.workspaceId).toBe(OLD_ID)
    expect(await chatState()).toEqual(stateBefore)
    expect(legacyBytes()).toEqual(sourceBefore)
  })
})
