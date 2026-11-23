import { afterEach, expect, it } from 'vitest'
import { openJournalDomainDatabase } from './database/journal-domain-database'
import { runJournalTransaction } from './database/journal-database'
import { registerJournalForkStages } from './journal-fork-stage-state'
import type { JournalForkStages } from './journal-fork-stages'
import { relocateJournalWorkspaceLinks } from './journal-workspace-relocation'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const close of cleanup.splice(0).toReversed()) {
    close()
  }
})

function domain() {
  const root = mkdtempSync(join(tmpdir(), 'orca-journal-relocation-'))
  const { db } = openJournalDomainDatabase(join(root, 'domain.db'))
  cleanup.push(
    () => rmSync(root, { recursive: true, force: true }),
    () => db.close()
  )
  const chat = db.prepare('INSERT INTO journal_chat_state(session_id,workspace_id) VALUES(?,?)')
  chat.run('chat-free', 'old')
  chat.run('chat-forked', 'old')
  return db
}

const link = (db: ReturnType<typeof domain>, id: string) =>
  db.prepare('SELECT workspace_id FROM journal_chat_state WHERE session_id=?').get(id)?.workspace_id

it('stops while a fork stage holds the chat and rolls the free chat back with it', () => {
  const db = domain()
  registerJournalForkStages(db, {
    holds: (sessionId: string) => sessionId === 'chat-forked',
    holdsAttachments: () => false,
    epochs: () => []
  } as unknown as JournalForkStages)

  expect(() =>
    runJournalTransaction(db, () =>
      relocateJournalWorkspaceLinks(db, [
        { sessionId: 'chat-free', workspaceId: 'new' },
        { sessionId: 'chat-forked', workspaceId: 'new' }
      ])
    )
  ).toThrow('agent_session_relocation_busy:chat-forked')
  expect(link(db, 'chat-free')).toBe('old')
  expect(link(db, 'chat-forked')).toBe('old')
})

it('stops while a fork holds attachments of the chat', () => {
  const db = domain()
  registerJournalForkStages(db, {
    holds: () => false,
    holdsAttachments: (sessionId: string) => sessionId === 'chat-forked',
    epochs: () => []
  } as unknown as JournalForkStages)

  expect(() =>
    relocateJournalWorkspaceLinks(db, [{ sessionId: 'chat-forked', workspaceId: 'new' }])
  ).toThrow('agent_session_relocation_busy:chat-forked')
})
