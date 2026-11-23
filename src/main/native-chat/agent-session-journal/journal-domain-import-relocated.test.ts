import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import Database from '../../sqlite/sync-database'
import { AGENT_SESSION_JOURNAL_QUEUE_SCHEMA_VERSION } from '../../../shared/agent-session/journal/agent-session-journal-types'
import { openJournalDomainDatabase } from './database/journal-domain-database'
import { openJournalDatabase, runJournalTransaction } from './database/journal-database'
import { insertJournalRow, publishJournalSessionEpoch } from './durable-rows/journal-row-table'
import { publishJournalOutcomeEpoch } from './outcomes/journal-outcome-epoch.test-fixture'
import { journalSqlRetryRows } from './journal-sql-retry-rows.test-fixture'
import { prepareJournalDomainImport } from './journal-domain-import'
import { finishJournalDomainImport } from './journal-domain-import-rows'
import { relocateJournalWorkspaceLinks } from './journal-workspace-relocation'

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const close of cleanup.splice(0).toReversed()) {
    close()
  }
})

/** The new file has no source history; the original stays separate and read-only. */
function savedChat(retained = true) {
  const root = mkdtempSync(join(tmpdir(), 'orca-domain-import-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const filename = join(root, 'agent-session-domain.db')
  const originalFilename = join(root, 'original.db')
  const { db: source } = openJournalDatabase(originalFilename)
  const { db } = openJournalDomainDatabase(filename)
  cleanup.push(() => db.close())
  const rows = journalSqlRetryRows(true)
  rows.push({
    v: AGENT_SESSION_JOURNAL_QUEUE_SCHEMA_VERSION,
    epoch: 'epoch',
    seq: rows.length + 1,
    ts: 100,
    fence: 1,
    kind: 'queue',
    messageId: 'steered',
    change: {
      op: 'queued',
      body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'later' }] },
      position: 2,
      queuedAt: null,
      deliveryMode: 'steer',
      unattended: true
    }
  })
  runJournalTransaction(source, () => {
    publishJournalSessionEpoch(source, { sessionId: 'session', workspaceId: 'workspace' }, 'epoch')
    if (retained) {
      publishJournalOutcomeEpoch(source, 'session', 'epoch', rows)
    } else {
      rows.forEach((row) => insertJournalRow(source, 'session', row))
    }
  })
  source.close()
  const reader = new Database(originalFilename, { readonly: true, fileMustExist: true })
  cleanup.push(() => reader.close())
  return { db, reader, originalFilename }
}

it('keeps the relocated workspace link when the legacy history converts afterwards', () => {
  const { db, reader } = savedChat()
  // The profile import copied the catalog row, unconverted, at the workspace the chat had.
  db.prepare('INSERT INTO journal_chat_state(session_id,workspace_id) VALUES(?,?)').run(
    'session',
    'workspace'
  )
  runJournalTransaction(db, () =>
    relocateJournalWorkspaceLinks(db, [{ sessionId: 'session', workspaceId: 'relocated' }])
  )

  const header = prepareJournalDomainImport(reader, 'session')
  expect(header?.workspaceId).toBe('workspace')
  runJournalTransaction(db, () => finishJournalDomainImport(db, header!))

  expect(
    db
      .prepare('SELECT workspace_id, epoch FROM journal_chat_state WHERE session_id=?')
      .get('session')
  ).toMatchObject({ workspace_id: 'relocated', epoch: 'epoch' })
})
