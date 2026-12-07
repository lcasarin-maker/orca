import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OrchestrationDb } from '../orchestration-db'
import '../contract-constants'
import '../messages/mailbox-routing-page'
import '../dispatch-row-writer'
import '../attempt-outcome-projection'
import { relocationAdmissionFence } from '../../../relocation-admission-fence'

const PANE = 'tab_a:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

describe('worker admission while a repo relocation is in flight', () => {
  let db: OrchestrationDb
  beforeEach(() => {
    db = new OrchestrationDb(':memory:')
  })
  afterEach(() => {
    relocationAdmissionFence.release('repo-1')
    db.close()
  })

  function startWorker(): string {
    const task = db.createTask({ runId: 'run_legacy_local', spec: 'worker under a move' })
    return db.createStartingWorkerDispatch({
      creator: { kind: 'system' },
      maxDepth: Number.MAX_SAFE_INTEGER,
      taskId: task.id,
      startOptions: { topology: 'current', agent: 'codex' }
    }).dispatch.id
  }

  const attach = (dispatchId: string, worktreeId: string) =>
    db.prepareStartingWorkerAuthority({
      dispatchId,
      handle: 'term_worker',
      paneKey: PANE,
      processIncarnation: 'runtime:pty-a:1',
      worktreeId,
      setupState: 'not_applicable',
      effects: []
    })

  it('refuses to bind a worker to a fenced workspace id and writes nothing, then admits after release', () => {
    const dispatchId = startWorker()
    relocationAdmissionFence.acquire('repo-1', ['repo-1::/old', 'repo-1::/new'])

    expect(() => attach(dispatchId, 'repo-1::/old')).toThrow(/relocation_in_progress:repo-1::\/old/)
    expect(() => attach(dispatchId, 'repo-1::/new')).toThrow(/relocation_in_progress/)
    expect(db.getWorkerDispatch(dispatchId)).toMatchObject({ state: 'starting', worktree_id: null })

    // A workspace outside the move is untouched by the fence.
    expect(() => attach(dispatchId, 'repo-2::/elsewhere')).not.toThrow()
  })

  it('names the cause while the fence is blocked, and admits again once released', () => {
    const dispatchId = startWorker()
    relocationAdmissionFence.acquire('repo-1', ['repo-1::/old'])
    relocationAdmissionFence.block('repo-1', 'revert failed; request /old to recover')

    expect(() => attach(dispatchId, 'repo-1::/old')).toThrow(
      /relocation_blocked:repo-1::\/old: revert failed; request \/old to recover/
    )
    relocationAdmissionFence.release('repo-1')
    expect(() => attach(dispatchId, 'repo-1::/old')).not.toThrow()
  })
  it('blocks admissions until the intent scan finishes', () => {
    const finish = relocationAdmissionFence.beginScan()
    try {
      expect(() => attach(startWorker(), 'repo-1::/old')).toThrow(/intent scan in progress/)
    } finally {
      finish()
    }
  })

  it('does not begin a relocation while a terminal is starting and rejects starts during a move', () => {
    const release = relocationAdmissionFence.holdTerminal('repo-1::/old')
    expect(() => relocationAdmissionFence.acquire('repo-1', ['repo-1::/old'])).toThrow(
      /terminal is starting/
    )
    release()
    relocationAdmissionFence.acquire('repo-1', ['repo-1::/old'])
    expect(() => relocationAdmissionFence.holdTerminal('repo-1::/old')).toThrow(
      /relocation_in_progress/
    )
  })
})
