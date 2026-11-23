import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentSessionExecutionLocation } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentSessionRecordStore } from './agent-session-record-store'
import {
  FIXTURE_NOW,
  reserveTestChat,
  settleTestChat
} from './agent-session-relocation.test-fixture'
import {
  closeTestAgentSessionRecordStores,
  openTestAgentSessionRecordStore
} from './agent-session-record-store-test-harness'
import {
  readPersistedTestAgentSessionStore,
  withTestAgentSessionDatabase
} from './agent-session-record-store-persistence.test-fixture'

const NOW = FIXTURE_NOW
const OLD_ID = 'repo-1::/work/old-name'
const NEW_ID = 'repo-1::/work/new-name'
const LOCATION: AgentSessionExecutionLocation = {
  executionHostId: 'local',
  wslDistro: null,
  workspaceId: OLD_ID,
  workspaceKind: 'git-worktree'
}

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'orca-agent-session-relocation-'))
})
afterEach(async () => {
  await closeTestAgentSessionRecordStores()
  await rm(directory, { recursive: true, force: true })
})

const open = (): Promise<AgentSessionRecordStore> => openTestAgentSessionRecordStore(directory)

/** Journal rows as the transcript owns them: seeded raw so their bytes can be compared. */
async function seedJournal(sessionId: string, workspaceId: string): Promise<void> {
  await withTestAgentSessionDatabase(directory, (db) => {
    db.prepare(
      'INSERT INTO journal_chat_state (session_id, workspace_id, epoch) VALUES (?, ?, ?)'
    ).run(sessionId, workspaceId, 'epoch-1')
    const row = db.prepare(
      'INSERT INTO journal_events (session_id, epoch, sequence, saved_at, changes_json) VALUES (?, ?, ?, ?, ?)'
    )
    row.run(sessionId, 'epoch-1', 1, NOW, '{"kind":"user","text":"hello  world"}')
    row.run(sessionId, 'epoch-1', 2, NOW + 1, '{"kind":"assistant","text":"unicode é ✓"}')
  })
}

type JournalView = { chatLink: string; transcriptSha: string }

function readJournal(sessionId: string): Promise<JournalView> {
  return withTestAgentSessionDatabase(directory, (db) => {
    const rows = db
      .prepare(
        'SELECT sequence, saved_at, changes_json FROM journal_events WHERE session_id=? ORDER BY sequence'
      )
      .all(sessionId)
    return {
      chatLink: String(
        db.prepare('SELECT workspace_id FROM journal_chat_state WHERE session_id=?').get(sessionId)
          ?.workspace_id
      ),
      transcriptSha: createHash('sha256').update(JSON.stringify(rows)).digest('hex')
    }
  })
}

const moves = [[OLD_ID, NEW_ID]] as const
const reverse = [[NEW_ID, OLD_ID]] as const

describe('AgentSessionRecordStore.relocateWorkspaces', () => {
  it('re-keys a settled chat: same session id, new workspace, transcript bytes untouched, visible after reopen', async () => {
    const store = await open()
    await settleTestChat(store, 'session-settled', LOCATION)
    await seedJournal('session-settled', OLD_ID)
    const before = await readJournal('session-settled')
    const recordBefore = store.getRecord('session-settled')

    const moved = await store.relocateWorkspaces('local', moves)
    expect(moved).toEqual([{ sessionId: 'session-settled', workspaceId: NEW_ID }])

    await closeTestAgentSessionRecordStores()
    const reopened = await open()
    const record = reopened.getRecord('session-settled')
    expect(record).toEqual({
      ...recordBefore,
      location: { ...LOCATION, workspaceId: NEW_ID }
    })
    expect(reopened.listWorkspaceSessions({ ...LOCATION, workspaceId: NEW_ID }).sessionIds).toEqual(
      ['session-settled']
    )
    expect(reopened.listWorkspaceSessions(LOCATION).sessionIds).toEqual([])
    expect(await readJournal('session-settled')).toEqual({
      chatLink: NEW_ID,
      transcriptSha: before.transcriptSha
    })
  })

  it('rejects a chat that holds a live claim, changing nothing', async () => {
    const store = await open()
    await reserveTestChat(store, 'session-active', LOCATION)
    await seedJournal('session-active', OLD_ID)
    const persisted = await readPersistedTestAgentSessionStore(directory)

    await expect(store.relocateWorkspaces('local', moves)).rejects.toThrow(
      /agent_session_relocation_running:session-active/
    )
    expect(await readPersistedTestAgentSessionStore(directory)).toEqual(persisted)
    expect((await readJournal('session-active')).chatLink).toBe(OLD_ID)
    expect(store.getRecord('session-active')?.location.workspaceId).toBe(OLD_ID)
  })

  it('rejects when the destination workspace already holds another chat, and leaves other hosts alone', async () => {
    const store = await open()
    await settleTestChat(store, 'session-settled', LOCATION)
    await reserveTestChat(store, 'session-occupant', { ...LOCATION, workspaceId: NEW_ID })
    const persisted = await readPersistedTestAgentSessionStore(directory)

    await expect(store.relocateWorkspaces('local', moves)).rejects.toThrow(
      /agent_session_relocation_destination_occupied:session-occupant/
    )
    expect(await readPersistedTestAgentSessionStore(directory)).toEqual(persisted)
    // Another host's chat at the same id is not this move's business.
    await expect(store.relocateWorkspaces('ssh:build-box', moves)).resolves.toEqual([])
  })

  it('repeating a finished move changes nothing, and the inverse restores the original link', async () => {
    const store = await open()
    await settleTestChat(store, 'session-settled', LOCATION)
    await seedJournal('session-settled', OLD_ID)
    const original = await readPersistedTestAgentSessionStore(directory)
    const transcript = (await readJournal('session-settled')).transcriptSha

    await store.relocateWorkspaces('local', moves)
    const moved = await readPersistedTestAgentSessionStore(directory)
    await expect(store.relocateWorkspaces('local', moves)).resolves.toEqual([])
    expect(await readPersistedTestAgentSessionStore(directory)).toEqual(moved)

    await store.relocateWorkspaces('local', reverse)
    expect(await readPersistedTestAgentSessionStore(directory)).toEqual(original)
    expect(await readJournal('session-settled')).toEqual({
      chatLink: OLD_ID,
      transcriptSha: transcript
    })
  })

  it('commits records and journal links together: a failing journal update rolls the record back', async () => {
    const store = await open()
    await settleTestChat(store, 'session-settled', LOCATION)
    await seedJournal('session-settled', OLD_ID)
    const persisted = await readPersistedTestAgentSessionStore(directory)
    await withTestAgentSessionDatabase(directory, (db) =>
      db.exec(
        "CREATE TRIGGER fail_chat_link BEFORE UPDATE ON journal_chat_state BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END"
      )
    )

    await expect(store.relocateWorkspaces('local', moves)).rejects.toThrow('disk I/O error')
    expect(await readPersistedTestAgentSessionStore(directory)).toEqual(persisted)
    expect((await readJournal('session-settled')).chatLink).toBe(OLD_ID)
    expect(store.getRecord('session-settled')?.location.workspaceId).toBe(OLD_ID)
  })

  it('stops inside the journal transaction when a settled chat still has input pending, restoring record, the journal link and transcript', async () => {
    const store = await open()
    await settleTestChat(store, 'session-settled', LOCATION)
    await seedJournal('session-settled', OLD_ID)
    await withTestAgentSessionDatabase(directory, (db) =>
      db
        .prepare(
          `INSERT INTO journal_submission_attempts
            (session_id, epoch, message_id, attempt_sequence, attempt_index, current, item_id,
             ordinal, submitted_at, fingerprint, dispatch_state, payload_json)
           VALUES ('session-settled', 'epoch-1', 'm-1', 1, 0, 1, 'item-1', 1, 1, 'fp', 'pending', '{}')`
        )
        .run()
    )
    const persisted = await readPersistedTestAgentSessionStore(directory)
    const before = await readJournal('session-settled')

    // The record alone looks settled, so only the journal's own check can refuse this.
    await expect(store.relocateWorkspaces('local', moves)).rejects.toThrow(
      /agent_session_relocation_busy:session-settled/
    )
    expect(await readPersistedTestAgentSessionStore(directory)).toEqual(persisted)
    expect(await readJournal('session-settled')).toEqual(before)
    expect(store.getRecord('session-settled')?.location.workspaceId).toBe(OLD_ID)
  })

  it('stops while a settled chat still has a waiting or returned queue card, restoring everything', async () => {
    for (const state of ['waiting', 'returned'] as const) {
      const store = await open()
      await settleTestChat(store, `session-${state}`, LOCATION)
      await seedJournal(`session-${state}`, OLD_ID)
      await withTestAgentSessionDatabase(directory, (db) =>
        db
          .prepare(
            `INSERT INTO journal_queue_cards (session_id, epoch, message_id, revision, state, position, payload_json)
             VALUES (?, 'epoch-1', 'card-1', 1, ?, 1, '{}')`
          )
          .run(`session-${state}`, state)
      )
      const persisted = await readPersistedTestAgentSessionStore(directory)
      await expect(store.relocateWorkspaces('local', moves)).rejects.toThrow(
        new RegExp(`agent_session_relocation_busy:session-${state}`)
      )
      expect(await readPersistedTestAgentSessionStore(directory)).toEqual(persisted)
      expect((await readJournal(`session-${state}`)).chatLink).toBe(OLD_ID)
      await closeTestAgentSessionRecordStores()
      await rm(directory, { recursive: true, force: true })
      directory = await mkdtemp(join(tmpdir(), 'orca-agent-session-relocation-'))
    }
  })

  it('moves every chat of the workspace or none: a busy second chat keeps the first where it was', async () => {
    const store = await open()
    await settleTestChat(store, 'session-first', LOCATION)
    await settleTestChat(store, 'session-second', LOCATION)
    await seedJournal('session-first', OLD_ID)
    await seedJournal('session-second', OLD_ID)
    await withTestAgentSessionDatabase(directory, (db) =>
      db
        .prepare(
          `INSERT INTO journal_submission_attempts
            (session_id, epoch, message_id, attempt_sequence, attempt_index, current, item_id,
             ordinal, submitted_at, fingerprint, dispatch_state, payload_json)
           VALUES ('session-second', 'epoch-1', 'm-1', 1, 0, 1, 'item-1', 1, 1, 'fp', 'pending', '{}')`
        )
        .run()
    )
    const persisted = await readPersistedTestAgentSessionStore(directory)

    await expect(store.relocateWorkspaces('local', moves)).rejects.toThrow(
      /agent_session_relocation_busy:session-second/
    )
    expect(await readPersistedTestAgentSessionStore(directory)).toEqual(persisted)
    expect((await readJournal('session-first')).chatLink).toBe(OLD_ID)
    expect(store.getRecord('session-first')?.location.workspaceId).toBe(OLD_ID)
  })

  it('re-keys a record that has no journal row without creating one', async () => {
    const store = await open()
    await settleTestChat(store, 'session-record-only', LOCATION)

    await expect(store.relocateWorkspaces('local', moves)).resolves.toEqual([
      { sessionId: 'session-record-only', workspaceId: NEW_ID }
    ])
    const rows = await withTestAgentSessionDatabase(directory, (db) =>
      db.prepare('SELECT COUNT(*) AS n FROM journal_chat_state').get()
    )
    expect(rows?.n).toBe(0)
    expect(store.getRecord('session-record-only')?.location.workspaceId).toBe(NEW_ID)
  })

  it('moves only the chats it was told to, and leaves a stranger at the old id alone', async () => {
    const store = await open()
    await settleTestChat(store, 'session-ours', LOCATION)
    await reserveTestChat(store, 'session-stranger', LOCATION)

    await expect(store.relocateWorkspaces('local', moves, ['session-ours'])).resolves.toEqual([
      { sessionId: 'session-ours', workspaceId: NEW_ID }
    ])
    expect(store.getRecord('session-stranger')?.location.workspaceId).toBe(OLD_ID)
  })
})
