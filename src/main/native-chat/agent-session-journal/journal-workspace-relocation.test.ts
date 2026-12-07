import { afterEach, expect, it, vi } from 'vitest'
import { openJournalDomainDatabase } from './database/journal-domain-database'
import { runJournalTransaction } from './database/journal-database'
import { JournalForkStages } from './journal-fork-stages'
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

/** The stages register themselves as the database's owner. */
const forkStages = (db: ReturnType<typeof domain>) => new JournalForkStages(db, tmpdir())

const link = (db: ReturnType<typeof domain>, id: string) =>
  db.prepare('SELECT workspace_id FROM journal_chat_state WHERE session_id=?').get(id)?.workspace_id

it('stops while a fork stage holds the chat and rolls the free chat back with it', () => {
  const db = domain()
  vi.spyOn(forkStages(db), 'holds').mockImplementation((sessionId) => sessionId === 'chat-forked')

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
  vi.spyOn(forkStages(db), 'holdsAttachments').mockImplementation(
    (sessionId) => sessionId === 'chat-forked'
  )

  expect(() =>
    relocateJournalWorkspaceLinks(db, [{ sessionId: 'chat-forked', workspaceId: 'new' }])
  ).toThrow('agent_session_relocation_busy:chat-forked')
})
