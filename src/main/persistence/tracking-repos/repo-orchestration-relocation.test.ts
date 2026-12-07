import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from '../../sqlite/sync-database'
import { createCoreTablesSql } from '../../runtime/orchestration/db/schema/create-core-tables-sql'
import { createGraphTablesSql } from '../../runtime/orchestration/db/schema/create-graph-tables-sql'
import {
  assertNoLiveWorkersInRelocation,
  relocateOrchestrationHistoryOnConnection
} from './repo-orchestration-relocation'

const MOVED = { worktreeIdMap: new Map([['repo-1::/old', 'repo-1::/new']]) }

describe('orchestration relocation', () => {
  let dir: string
  let db: Database
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orca-orch-relocate-'))
    db = new Database(join(dir, 'orchestration.db'))
    db.exec(createCoreTablesSql())
    db.exec(createGraphTablesSql())
    const dispatch = db.prepare(
      `INSERT INTO worker_dispatches (dispatch_id, state, worktree_id, agent_terminal_handle)
       VALUES (?, ?, ?, ?)`
    )
    dispatch.run('pty-settled', 'succeeded', 'repo-1::/old', 'term-1')
    dispatch.run('chat-settled', 'succeeded', 'repo-1::/old', 'structured:chat-1')
    dispatch.run('chat-live', 'ready', 'repo-1::/old', 'structured:chat-2')
    dispatch.run('other-repo', 'succeeded', 'repo-9::/old', 'term-9')
    db.prepare(
      `INSERT INTO worker_terminal_resources (id, origin_dispatch_id, owner_dispatch_id, worktree_id, terminal_handle)
       VALUES ('res-1', 'pty-settled', 'pty-settled', 'repo-1::/old', 'term-1')`
    ).run()
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const links = (): string[] =>
    db
      .prepare(`SELECT dispatch_id || '=' || worktree_id AS link FROM worker_dispatches ORDER BY 1`)
      .all()
      .map((row) => String(row.link))

  it('refuses, writing nothing, while a chat worker is live in a moved workspace', () => {
    expect(() => assertNoLiveWorkersInRelocation(db, MOVED)).toThrow(/chat-live/)
    expect(() => relocateOrchestrationHistoryOnConnection(db, MOVED)).toThrow(/chat-live/)
    expect(links()).toEqual([
      'chat-live=repo-1::/old',
      'chat-settled=repo-1::/old',
      'other-repo=repo-9::/old',
      'pty-settled=repo-1::/old'
    ])
  })

  it('refuses active remote attachments in moved workspaces without rewriting them', () => {
    db.prepare(
      `UPDATE worker_dispatches SET state = 'stopped' WHERE dispatch_id = 'chat-live'`
    ).run()
    db.prepare(`INSERT INTO remote_dispatch_attachments (dispatch_id, task_id, home_peer_fingerprint, runtime_epoch, state, worktree_id)
      VALUES ('remote-1', 'task-1', 'peer', 'runtime', 'ready', 'repo-1::/old')`).run()
    expect(() => assertNoLiveWorkersInRelocation(db, MOVED)).toThrow(/remote-1/)
    expect(() => relocateOrchestrationHistoryOnConnection(db, MOVED)).toThrow(/remote-1/)
    expect(
      db
        .prepare(`SELECT worktree_id FROM remote_dispatch_attachments WHERE dispatch_id='remote-1'`)
        .get()?.worktree_id
    ).toBe('repo-1::/old')
  })

  it('re-points settled PTY and chat dispatches and terminal rows, leaving other repos', () => {
    db.prepare(
      `UPDATE worker_dispatches SET state = 'stopped' WHERE dispatch_id = 'chat-live'`
    ).run()
    expect(() => assertNoLiveWorkersInRelocation(db, MOVED)).not.toThrow()
    relocateOrchestrationHistoryOnConnection(db, MOVED)
    expect(links()).toEqual([
      'chat-live=repo-1::/new',
      'chat-settled=repo-1::/new',
      'other-repo=repo-9::/old',
      'pty-settled=repo-1::/new'
    ])
    expect(
      db.prepare(`SELECT worktree_id FROM worker_terminal_resources`).all()[0].worktree_id
    ).toBe('repo-1::/new')
    // A retry after a crash between stores finds nothing left to move.
    expect(() => relocateOrchestrationHistoryOnConnection(db, MOVED)).not.toThrow()
  })
})
