import { potentiallyLiveRemoteAttachmentSql } from '../../runtime/orchestration/db/federation/remote-attachment-liveness'
import type Database from '../../sqlite/sync-database'

type WorktreeIdMove = { worktreeIdMap: ReadonlyMap<string, string> }

// Same recoverable set the WSL move gates on; chat (structured) workers are included here.
const LIVE_WORKER_STATES = ['starting', 'ready', 'start_unknown', 'stopping', 'stop_unknown']
const LIVE_STATES_SQL = `(${LIVE_WORKER_STATES.map((state) => `'${state}'`).join(', ')})`

type Link = { table: 'worker_dispatches' | 'worker_terminal_resources'; key: string; from: string }

function hasTable(db: Database, table: string): boolean {
  return (
    db
      .prepare(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .all(table).length > 0
  )
}

/** Local rows only: a federated dispatch names the remote host's workspace, which a local move leaves alone. */
function plannedLinks(db: Database, move: WorktreeIdMove): { links: Link[]; live: string[] } {
  const links: Link[] = []
  const live: string[] = []
  if (hasTable(db, 'remote_dispatch_attachments')) {
    const attachments = db
      .prepare(
        `SELECT dispatch_id, worktree_id FROM remote_dispatch_attachments WHERE worktree_id IS NOT NULL AND ${potentiallyLiveRemoteAttachmentSql()}`
      )
      .all()
    for (const row of attachments) {
      if (move.worktreeIdMap.has(String(row.worktree_id))) {
        live.push(String(row.dispatch_id))
      }
    }
  }
  if (!hasTable(db, 'worker_dispatches')) {
    return { links, live }
  }
  const federated = hasTable(db, 'federated_dispatches')
    ? `AND NOT EXISTS (SELECT 1 FROM federated_dispatches f WHERE f.dispatch_id = w.dispatch_id)`
    : ''
  const dispatches = db
    .prepare(
      `SELECT w.dispatch_id AS id, w.worktree_id AS worktree_id,
              w.state IN ${LIVE_STATES_SQL} AS live
         FROM worker_dispatches w WHERE w.worktree_id IS NOT NULL ${federated}`
    )
    .all()
  for (const row of dispatches) {
    const from = String(row.worktree_id)
    if (!move.worktreeIdMap.has(from)) {
      continue
    }
    links.push({ table: 'worker_dispatches', key: String(row.id), from })
    if (row.live === 1) {
      live.push(String(row.id))
    }
  }
  if (hasTable(db, 'worker_terminal_resources')) {
    const attachments = hasTable(db, 'remote_dispatch_attachments')
      ? `AND NOT EXISTS (SELECT 1 FROM remote_dispatch_attachments a WHERE a.dispatch_id = r.owner_dispatch_id)`
      : ''
    const resources = db
      .prepare(
        `SELECT r.id AS id, r.worktree_id AS worktree_id,
                COALESCE(w.state IN ${LIVE_STATES_SQL}, 0) AS live
           FROM worker_terminal_resources r
           LEFT JOIN worker_dispatches w ON w.dispatch_id = r.owner_dispatch_id
          WHERE r.worktree_id IS NOT NULL ${attachments}`
      )
      .all()
    for (const row of resources) {
      const from = String(row.worktree_id)
      if (move.worktreeIdMap.has(from)) {
        links.push({ table: 'worker_terminal_resources', key: String(row.id), from })
        if (row.live === 1) {
          live.push(String(row.id))
        }
      }
    }
  }
  return { links, live }
}

function describeLive(live: readonly string[]): string {
  return `Repo relocation refused: worker dispatches still running in the moved workspaces (${live.join(', ')}). Stop or let them settle first.`
}

/** Read-only: throws, writing nothing, while any worker (PTY or chat) runs in a moved workspace. */
export function assertNoLiveWorkersInRelocation(db: Database, move: WorktreeIdMove): void {
  const { live } = plannedLinks(db, move)
  if (live.length > 0) {
    throw new Error(describeLive(live))
  }
}

/**
 * Re-points settled Run/worker-dispatch links in orchestration.db, chat workers included, in one
 * write transaction planned before any write. `updated_at` is left alone so history keeps its
 * order. Idempotent: a retry after a crash between stores finds nothing left to move.
 */
export function relocateOrchestrationHistoryOnConnection(db: Database, move: WorktreeIdMove): void {
  if (move.worktreeIdMap.size === 0) {
    return
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    const { links, live } = plannedLinks(db, move)
    if (live.length > 0) {
      throw new Error(describeLive(live))
    }
    const pk = { worker_dispatches: 'dispatch_id', worker_terminal_resources: 'id' }
    for (const link of links) {
      const to = move.worktreeIdMap.get(link.from) ?? link.from
      db.prepare(
        `UPDATE ${link.table} SET worktree_id = ? WHERE ${pk[link.table]} = ? AND worktree_id = ?`
      ).run(to, link.key, link.from)
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
