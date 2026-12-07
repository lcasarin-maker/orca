import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { closeTestStores, createStore, testState } from '../../persistence/persistence-test-harness'
import { withTestAgentSessionDatabase } from '../agent-session/records/agent-session-record-store-persistence.test-fixture'
import type { Store } from '../../persistence/loading-store/store'
import type { AgentSessionExecutionLocation } from '../../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentSessionRecordStore } from '../agent-session/records/agent-session-record-store'
import {
  closeTestAgentSessionRecordStores,
  openTestAgentSessionRecordStore
} from '../agent-session/records/agent-session-record-store-test-harness'
import {
  reserveTestChat,
  settleTestChat
} from '../agent-session/records/agent-session-relocation.test-fixture'
import Database from '../../sqlite/sync-database'
import { createCoreTablesSql } from '../orchestration/db/schema/create-core-tables-sql'
import {
  assertNoLiveWorkersInRelocation,
  relocateOrchestrationHistoryOnConnection
} from '../../persistence/tracking-repos/repo-orchestration-relocation'
import { hostWorktreeTarget } from '../../../shared/worktree/host-qualified-identity'
import { relocationAdmissionFence } from '../relocation-admission-fence'
import { RuntimeProjectHostSetupController } from './runtime-project-host-setup-controller'

type RuntimeProjectHostSetupDeps = ConstructorParameters<
  typeof RuntimeProjectHostSetupController
>[0]

vi.mock('electron', () => ({
  BrowserWindow: class {},
  app: { getPath: () => testState.dir },
  safeStorage: { isEncryptionAvailable: () => false },
  ipcMain: { handle: () => {} }
}))
// Worktree creation/listing caches are irrelevant to relocation and drag in the git runner.
vi.mock('../../ipc/worktrees/removal/registered-worktree-roots-cache', () => ({
  invalidateAuthorizedRootsCache: vi.fn()
}))
vi.mock('../../ipc/worktrees/listing/worktree-change-invalidators', () => ({
  runWorktreeChangeInvalidators: vi.fn()
}))
vi.mock('../../workspaces/creation/worktree-root-preparation', () => ({
  prepareLocalWorktreeRootForRepo: vi.fn()
}))
vi.mock('../../workspaces/creation/worktree-create-in-flight', () => ({
  assertNoProjectWorktreeCreate: vi.fn()
}))
vi.mock(
  '../../workspaces/creation/preparation/worktree-create-preparation-project-removal',
  () => ({
    releaseWorktreeCreatePreparationsForRepo: vi.fn()
  })
)
vi.mock('../workspaces/removal/project-removal-impact', () => ({
  countRepoWorkspacesWithMetadata: vi.fn(),
  describeProjectRemovalRefusal: vi.fn()
}))
// Webhook matching lives in a cloud package this test never exercises.
vi.mock('../../webhooks/webhook-rule-check', () => ({ settleAutomationTriggers: vi.fn() }))
vi.mock('../../telemetry/client', () => ({ track: vi.fn() }))
vi.mock('../../telemetry/cohort-classifier', () => ({ getCohortAtEmit: vi.fn() }))

let OLD: string
let MOVED: string
let MAIN_OLD: string
let MAIN_NEW: string
let store: Store
let db: Database

// The real chat record store (own worker and journal database), seeded with one settled chat.
let chatStore: AgentSessionRecordStore
const chatDirectory = (): string => join(testState.dir, 'chats')
const intentDirectory = (): string => join(testState.dir, 'relocation-intents')
const chatAt = (workspaceId: string): AgentSessionExecutionLocation => ({
  executionHostId: 'local',
  wslDistro: null,
  workspaceId,
  workspaceKind: 'git-worktree'
})
const chatWorkspace = (): string | undefined =>
  chatStore.getRecord('chat-history')?.location.workspaceId

function makeController(
  current: Store,
  extra: {
    openAgentSessionRecordStore?: RuntimeProjectHostSetupDeps['openAgentSessionRecordStore']
    chats?: RuntimeProjectHostSetupDeps['chats']
    notifyWorktreeFolderRenamed?: RuntimeProjectHostSetupDeps['notifyWorktreeFolderRenamed']
    countLiveTerminalsForRepo?: RuntimeProjectHostSetupDeps['countLiveTerminalsForRepo']
  } = {
    openAgentSessionRecordStore: async () => chatStore
  }
): RuntimeProjectHostSetupController {
  return new RuntimeProjectHostSetupController({
    getStore: () => current,
    listRepos: () => current.getRepos(),
    addRepo: vi.fn(),
    cloneRepo: vi.fn(),
    invalidateResolvedWorktrees: vi.fn(),
    invalidateWorktreeScan: vi.fn(),
    notifyReposChanged: vi.fn(),
    notifyWorktreeFolderRenamed: vi.fn(),
    enqueueRepositoryMetadata: vi.fn(),
    resolveRepositoryMetadata: vi.fn().mockResolvedValue(true),
    countLiveTerminalsForRepo: () => 0,
    relocationIntentDirectory: intentDirectory(),
    runLinks: {
      assertNoLiveWorkers: (worktreeIdMap) =>
        assertNoLiveWorkersInRelocation(db, { worktreeIdMap }),
      relocate: (worktreeIdMap) => relocateOrchestrationHistoryOnConnection(db, { worktreeIdMap })
    },
    ...extra
  })
}

const setupId = (current: Store): string => {
  const setup = current.getProjectHostSetups().find((entry) => entry.repoId === 'repo-1')
  if (!setup) {
    throw new Error('no setup')
  }
  return setup.id
}

const runLinks = (): string[] =>
  db
    .prepare(`SELECT dispatch_id || '=' || worktree_id AS link FROM worker_dispatches ORDER BY 1`)
    .all()
    .map((row) => String(row.link))

beforeEach(async () => {
  testState.dir = mkdtempSync(join(tmpdir(), 'orca-relocation-'))
  OLD = join(testState.dir, 'old-name')
  MOVED = join(testState.dir, 'new-name')
  MAIN_OLD = `repo-1::${OLD}`
  MAIN_NEW = `repo-1::${MOVED}`
  mkdirSync(MOVED, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: MOVED })
  store = createStore()
  store.addRepo({
    id: 'repo-1',
    path: OLD,
    displayName: 'Argo',
    badgeColor: '#000',
    addedAt: 0,
    kind: 'git'
  })
  store.setWorktreeMeta(hostWorktreeTarget({ id: MAIN_OLD, hostId: 'local' }), {
    hostId: 'local',
    instanceId: 'inst-main'
  })
  // What a restart would load: the registry as saved before the move.
  await store.flushPendingOrThrowAsync()
  db = new Database(join(testState.dir, 'orchestration.db'))
  db.exec(createCoreTablesSql())
  const dispatch = db.prepare(
    `INSERT INTO worker_dispatches (dispatch_id, state, worktree_id, agent_terminal_handle)
     VALUES (?, ?, ?, ?)`
  )
  dispatch.run('pty-settled', 'succeeded', MAIN_OLD, 'term-1')
  dispatch.run('chat-settled', 'succeeded', MAIN_OLD, 'structworker_1')
  chatStore = await openTestAgentSessionRecordStore(chatDirectory())
  await settleTestChat(chatStore, 'chat-history', chatAt(MAIN_OLD))
})

afterEach(async () => {
  relocationAdmissionFence.release('repo-1')
  relocationAdmissionFence.releaseAll()
  db.close()
  await closeTestAgentSessionRecordStores()
  await closeTestStores()
  rmSync(testState.dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

const repoPath = (current: Store): string | undefined => current.getRepo('repo-1')?.path
const metaKeys = (current: Store): string[] => Object.keys(current.getAllWorktreeMeta())

describe('runtime setup-update --path on a repo-backed setup (real Store + orchestration DB)', () => {
  it('moves repo, workspace identity and settled PTY and chat Run links, then saves once', async () => {
    const flush = vi.spyOn(store, 'flushPendingOrThrowAsync')
    await makeController(store).updateSetup({ setupId: setupId(store), updates: { path: MOVED } })

    expect(repoPath(store)).toBe(MOVED)
    expect(metaKeys(store)).toEqual([MAIN_NEW])
    expect(store.getAllWorktreeMeta()[MAIN_NEW].instanceId).toBe('inst-main')
    expect(runLinks()).toEqual([`chat-settled=${MAIN_NEW}`, `pty-settled=${MAIN_NEW}`])
    expect(flush).toHaveBeenCalledTimes(1)
  })

  it('moves stored automation and settled run workspace identities', async () => {
    const automation = store.createAutomation({
      name: 'Scheduled',
      prompt: 'Run checks',
      agentId: 'claude',
      projectId: 'repo-1',
      workspaceMode: 'existing',
      workspaceId: MAIN_OLD,
      timezone: 'UTC',
      rrule: 'FREQ=DAILY',
      dtstart: 1
    })
    const run = store.createAutomationRun(automation, 2)
    store.updateAutomationRun({ runId: run.id, status: 'completed' })
    await makeController(store).updateSetup({ setupId: setupId(store), updates: { path: MOVED } })
    expect(store.listAutomations().find((row) => row.id === automation.id)?.workspaceId).toBe(
      MAIN_NEW
    )
    expect(store.listAutomationRuns().find((row) => row.id === run.id)?.workspaceId).toBe(MAIN_NEW)
  })

  it('refuses a move while a terminal remains live', async () => {
    await expect(
      makeController(store, {
        openAgentSessionRecordStore: async () => chatStore,
        countLiveTerminalsForRepo: () => 1
      }).updateSetup({ setupId: setupId(store), updates: { path: MOVED } })
    ).rejects.toThrow(/live terminals/)
    expect(repoPath(store)).toBe(OLD)
  })

  it('refuses a move while an automation run is active', async () => {
    const automation = store.createAutomation({
      name: 'Scheduled',
      prompt: 'Run checks',
      agentId: 'claude',
      projectId: 'repo-1',
      workspaceMode: 'existing',
      workspaceId: MAIN_OLD,
      timezone: 'UTC',
      rrule: 'FREQ=DAILY',
      dtstart: 1
    })
    store.createAutomationRun(automation, 2)
    await expect(
      makeController(store).updateSetup({ setupId: setupId(store), updates: { path: MOVED } })
    ).rejects.toThrow(/automation runs are still active/)
    expect(repoPath(store)).toBe(OLD)
  })

  it('announces the moved workspace as a rename, so a running UI re-keys it', async () => {
    const renamed: string[][] = []
    await makeController(store, {
      openAgentSessionRecordStore: async () => chatStore,
      notifyWorktreeFolderRenamed: (...rename) => renamed.push(rename)
    }).updateSetup({ setupId: setupId(store), updates: { path: MOVED } })

    expect(renamed).toEqual([['repo-1', MAIN_OLD, MAIN_NEW]])
  })

  it('moves the chat of a main workspace that has no saved metadata', async () => {
    store.removeWorktreeMeta(hostWorktreeTarget({ id: MAIN_OLD, hostId: 'local' }))
    await makeController(store).updateSetup({ setupId: setupId(store), updates: { path: MOVED } })

    expect(chatWorkspace()).toBe(MAIN_NEW)
    expect(runLinks()).toEqual([`chat-settled=${MAIN_NEW}`, `pty-settled=${MAIN_NEW}`])
  })

  it('refuses a missing destination before mutating any store', async () => {
    await expect(
      makeController(store).updateSetup({
        setupId: setupId(store),
        updates: { path: join(testState.dir, 'missing') }
      })
    ).rejects.toThrow(/not an existing directory/)
    expect(repoPath(store)).toBe(OLD)
    expect(runLinks()).toEqual([`chat-settled=${MAIN_OLD}`, `pty-settled=${MAIN_OLD}`])
    expect(chatWorkspace()).toBe(MAIN_OLD)
  })

  it('refuses while a chat worker is live, before touching profile or Run links', async () => {
    db.prepare(
      `INSERT INTO worker_dispatches (dispatch_id, state, worktree_id, agent_terminal_handle)
       VALUES ('chat-live', 'ready', ?, 'structworker_2')`
    ).run(MAIN_OLD)
    const flush = vi.spyOn(store, 'flushPendingOrThrowAsync')
    await expect(
      makeController(store).updateSetup({ setupId: setupId(store), updates: { path: MOVED } })
    ).rejects.toThrow(/chat-live/)

    expect(repoPath(store)).toBe(OLD)
    expect(metaKeys(store)).toEqual([MAIN_OLD])
    expect(runLinks()).toContain(`chat-settled=${MAIN_OLD}`)
    expect(flush).not.toHaveBeenCalled()
  })

  it('keeps a settled chat: same session id, new workspace link, nothing else rewritten', async () => {
    await makeController(store).updateSetup({ setupId: setupId(store), updates: { path: MOVED } })
    expect(chatWorkspace()).toBe(MAIN_NEW)
    // Visible by id at the new path after the chat store reopens.
    await closeTestAgentSessionRecordStores()
    chatStore = await openTestAgentSessionRecordStore(chatDirectory())
    expect(chatStore.listWorkspaceSessions(chatAt(MAIN_NEW)).sessionIds).toEqual(['chat-history'])
    expect(chatStore.listWorkspaceSessions(chatAt(MAIN_OLD)).sessionIds).toEqual([])
  })

  it('aborts without mutating when a chat is running in a moved workspace', async () => {
    await reserveTestChat(chatStore, 'chat-working', chatAt(MAIN_OLD))
    const flush = vi.spyOn(store, 'flushPendingOrThrowAsync')
    await expect(
      makeController(store).updateSetup({ setupId: setupId(store), updates: { path: MOVED } })
    ).rejects.toThrow(/chat-working/)

    expect(repoPath(store)).toBe(OLD)
    expect(metaKeys(store)).toEqual([MAIN_OLD])
    expect(runLinks()).toEqual([`chat-settled=${MAIN_OLD}`, `pty-settled=${MAIN_OLD}`])
    expect(chatWorkspace()).toBe(MAIN_OLD)
    expect(flush).not.toHaveBeenCalled()
  })

  it('rolls everything back when another chat already holds the destination workspace', async () => {
    await reserveTestChat(chatStore, 'chat-occupant', chatAt(MAIN_NEW))
    await expect(
      makeController(store).updateSetup({ setupId: setupId(store), updates: { path: MOVED } })
    ).rejects.toThrow(/agent_session_relocation_destination_occupied:chat-occupant/)

    expect(repoPath(store)).toBe(OLD)
    expect(runLinks()).toEqual([`chat-settled=${MAIN_OLD}`, `pty-settled=${MAIN_OLD}`])
    expect(chatWorkspace()).toBe(MAIN_OLD)
  })

  it('refuses when the runtime cannot inspect chats at all', async () => {
    await expect(
      makeController(store, { openAgentSessionRecordStore: undefined }).updateSetup({
        setupId: setupId(store),
        updates: { path: MOVED }
      })
    ).rejects.toThrow(/cannot inspect chat sessions/)
    expect(repoPath(store)).toBe(OLD)
  })

  it('rolls registry and Run links back when the save throws, and reports the original error', async () => {
    vi.spyOn(store, 'flushPendingOrThrowAsync').mockRejectedValueOnce(new Error('disk full'))
    await expect(
      makeController(store).updateSetup({ setupId: setupId(store), updates: { path: MOVED } })
    ).rejects.toThrow('disk full')

    expect(repoPath(store)).toBe(OLD)
    expect(metaKeys(store)).toEqual([MAIN_OLD])
    expect(store.getAllWorktreeMeta()[MAIN_OLD].instanceId).toBe('inst-main')
    expect(runLinks()).toEqual([`chat-settled=${MAIN_OLD}`, `pty-settled=${MAIN_OLD}`])
    expect(chatWorkspace()).toBe(MAIN_OLD)
  })

  it('reports a persistent save failure as not fully reverted, with memory and Run links back at the old path', async () => {
    vi.spyOn(store, 'flushPendingOrThrowAsync').mockRejectedValue(new Error('disk gone'))
    const outcome = await makeController(store)
      .updateSetup({ setupId: setupId(store), updates: { path: MOVED } })
      .catch((error: unknown) => error)

    expect(outcome).toBeInstanceOf(AggregateError)
    expect(String(outcome)).toMatch(/could not be reverted/)
    expect(relocationAdmissionFence.get('repo-1')?.state).toBe('blocked')
    expect(repoPath(store)).toBe(OLD)
    expect(runLinks()).toEqual([`chat-settled=${MAIN_OLD}`, `pty-settled=${MAIN_OLD}`])
    expect(chatWorkspace()).toBe(MAIN_OLD)
  })

  it('resumes deterministically after a crash between the Run store and the profile save', async () => {
    // The first attempt committed Run links, then the process died before the profile was saved.
    relocateOrchestrationHistoryOnConnection(db, { worktreeIdMap: new Map([[MAIN_OLD, MAIN_NEW]]) })
    await chatStore.relocateWorkspaces('local', [[MAIN_OLD, MAIN_NEW]])
    await closeTestStores()
    store = createStore()
    expect(repoPath(store)).toBe(OLD)
    expect(chatWorkspace()).toBe(MAIN_NEW)
    expect(runLinks()).toEqual([`chat-settled=${MAIN_NEW}`, `pty-settled=${MAIN_NEW}`])

    await makeController(store).updateSetup({ setupId: setupId(store), updates: { path: MOVED } })

    expect(repoPath(store)).toBe(MOVED)
    expect(metaKeys(store)).toEqual([MAIN_NEW])
    expect(runLinks()).toEqual([`chat-settled=${MAIN_NEW}`, `pty-settled=${MAIN_NEW}`])
    expect(chatWorkspace()).toBe(MAIN_NEW)
  })

  describe('admission fence while a relocation is in flight', () => {
    // A chat store whose relocate commits durably and then reports a writer fault, as a crash
    // between the journal commit and its acknowledgement would.
    const faultyAfterCommit = (matchSource: string) => ({
      listRecords: () => chatStore.listRecords(),
      relocateWorkspaces: async (
        host: Parameters<AgentSessionRecordStore['relocateWorkspaces']>[0],
        moves: Parameters<AgentSessionRecordStore['relocateWorkspaces']>[1],
        ids: Parameters<AgentSessionRecordStore['relocateWorkspaces']>[2]
      ) => {
        const done = await chatStore.relocateWorkspaces(host, moves, ids)
        if (moves[0][0] === matchSource) {
          throw new Error('writer fault after commit')
        }
        return done
      }
    })

    it('inverts a chat move whose acknowledgement failed after the durable commit', async () => {
      await expect(
        makeController(store, {
          openAgentSessionRecordStore: async () => faultyAfterCommit(MAIN_OLD)
        }).updateSetup({ setupId: setupId(store), updates: { path: MOVED } })
      ).rejects.toThrow('writer fault after commit')

      expect(repoPath(store)).toBe(OLD)
      expect(chatWorkspace()).toBe(MAIN_OLD)
      expect(runLinks()).toEqual([`chat-settled=${MAIN_OLD}`, `pty-settled=${MAIN_OLD}`])
    })

    it('keeps unrelated automation edits and refuses moved edits during rollback', async () => {
      store.addRepo({
        id: 'repo-9',
        path: '/elsewhere',
        displayName: 'Other',
        badgeColor: '#000',
        addedAt: 0,
        kind: 'git'
      })
      const create = (name: string, workspaceId: string, projectId: string) =>
        store.createAutomation({
          name,
          prompt: 'Run checks',
          agentId: 'claude',
          projectId,
          workspaceMode: 'existing',
          workspaceId,
          timezone: 'UTC',
          rrule: 'FREQ=DAILY',
          dtstart: 1
        })
      const moved = create('Moved', MAIN_OLD, 'repo-1')
      const other = create('Other', 'repo-9::/elsewhere', 'repo-9')
      let refused = ''
      vi.spyOn(store, 'flushPendingOrThrowAsync').mockImplementationOnce(async () => {
        try {
          store.updateAutomation(moved.id, { name: 'Should not write' })
        } catch (error) {
          refused = String(error)
        }
        store.updateAutomation(other.id, { name: 'Preserved edit' })
        throw new Error('disk full')
      })
      await expect(
        makeController(store).updateSetup({ setupId: setupId(store), updates: { path: MOVED } })
      ).rejects.toThrow('disk full')
      expect(refused).toMatch(/relocation_in_progress/)
      expect(store.listAutomations().find((row) => row.id === moved.id)).toMatchObject({
        name: 'Moved',
        workspaceId: MAIN_OLD
      })
      expect(store.listAutomations().find((row) => row.id === other.id)?.name).toBe(
        'Preserved edit'
      )
    })

    it('rejects a chat admitted at the old id while the save is in flight, so the inverse cannot collide', async () => {
      let racer = 'not tried'
      vi.spyOn(store, 'flushPendingOrThrowAsync').mockImplementationOnce(async () => {
        racer = await reserveTestChat(chatStore, 'chat-racer', chatAt(MAIN_OLD)).then(
          () => 'admitted',
          (error: Error) => error.message
        )
        throw new Error('disk full')
      })
      await expect(
        makeController(store).updateSetup({ setupId: setupId(store), updates: { path: MOVED } })
      ).rejects.toThrow('disk full')

      expect(racer).toMatch(/relocation_in_progress/)
      expect(repoPath(store)).toBe(OLD)
      expect(chatWorkspace()).toBe(MAIN_OLD)
      expect(chatStore.getRecord('chat-racer')).toBeNull()
    })
  })

  describe('a move that cannot be reverted stays blocked and recoverable', () => {
    it('blocks admission with its cause, refuses other paths, and recovers on the old path', async () => {
      let healed = false
      const brokenInverse: NonNullable<
        RuntimeProjectHostSetupDeps['openAgentSessionRecordStore']
      > = async () => ({
        listRecords: () => chatStore.listRecords(),
        relocateWorkspaces: async (host, moves, ids) => {
          if (moves[0][0] === MAIN_NEW && !healed) {
            throw new Error('journal writer down')
          }
          return chatStore.relocateWorkspaces(host, moves, ids)
        }
      })
      vi.spyOn(store, 'flushPendingOrThrowAsync').mockRejectedValueOnce(new Error('disk full'))
      const controller = makeController(store, { openAgentSessionRecordStore: brokenInverse })

      const failure = await controller
        .updateSetup({ setupId: setupId(store), updates: { path: MOVED } })
        .catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(AggregateError)
      expect(String(failure)).toMatch(
        /relocation_blocked:.*journal writer down.*Request .*old-name to recover/s
      )

      // Chats stay at the new id; nothing may be admitted at either id meanwhile.
      expect(chatWorkspace()).toBe(MAIN_NEW)
      for (const id of [MAIN_OLD, MAIN_NEW]) {
        await expect(reserveTestChat(chatStore, 'chat-blocked', chatAt(id))).rejects.toThrow(
          /relocation_blocked:.*disk full/s
        )
      }
      // Another path is refused with the same cause; the move is not silently retried.
      await expect(
        controller.updateSetup({ setupId: setupId(store), updates: { path: MOVED } })
      ).rejects.toThrow(/relocation_blocked/)

      healed = true
      await controller.updateSetup({ setupId: setupId(store), updates: { path: OLD } })

      expect(repoPath(store)).toBe(OLD)
      expect(chatWorkspace()).toBe(MAIN_OLD)
      expect(runLinks()).toEqual([`chat-settled=${MAIN_OLD}`, `pty-settled=${MAIN_OLD}`])
      await expect(
        reserveTestChat(chatStore, 'chat-after', chatAt(MAIN_NEW))
      ).resolves.toBeDefined()
    })
  })

  it('refuses, rather than orphan a settled chat, when the runtime cannot re-point chat links', async () => {
    await expect(
      makeController(store, {
        chats: {
          inspect: async () => ({ running: [], settled: ['chat-history'] })
        }
      }).updateSetup({ setupId: setupId(store), updates: { path: MOVED } })
    ).rejects.toThrow(/cannot re-point/)
    expect(repoPath(store)).toBe(OLD)
    expect(chatWorkspace()).toBe(MAIN_OLD)
  })

  describe('with the chat in the real journal database', () => {
    const seedJournal = (): Promise<void> =>
      withTestAgentSessionDatabase(chatDirectory(), (db) => {
        db.prepare(
          'INSERT INTO journal_chat_state (session_id, workspace_id, epoch) VALUES (?, ?, ?)'
        ).run('chat-history', MAIN_OLD, 'epoch-1')
        const event = db.prepare(
          'INSERT INTO journal_events (session_id, epoch, sequence, saved_at, changes_json) VALUES (?, ?, ?, ?, ?)'
        )
        event.run('chat-history', 'epoch-1', 1, 1, '{"kind":"user","text":"hello  world"}')
        event.run('chat-history', 'epoch-1', 2, 2, '{"kind":"assistant","text":"unicode é ✓"}')
      })
    const journal = (): Promise<{ link: string; transcript: string }> =>
      withTestAgentSessionDatabase(chatDirectory(), (db) => ({
        link: String(
          db
            .prepare('SELECT workspace_id FROM journal_chat_state WHERE session_id=?')
            .get('chat-history')?.workspace_id
        ),
        transcript: createHash('sha256')
          .update(
            JSON.stringify(db.prepare('SELECT * FROM journal_events ORDER BY sequence').all())
          )
          .digest('hex')
      }))

    it('moves the journal link with the chat, keeps the transcript bytes, and the inverse restores both', async () => {
      await seedJournal()
      const before = await journal()
      vi.spyOn(store, 'flushPendingOrThrowAsync').mockRejectedValueOnce(new Error('disk full'))
      await expect(
        makeController(store).updateSetup({ setupId: setupId(store), updates: { path: MOVED } })
      ).rejects.toThrow('disk full')
      expect(await journal()).toEqual(before)

      await makeController(store).updateSetup({ setupId: setupId(store), updates: { path: MOVED } })
      expect(await journal()).toEqual({ link: MAIN_NEW, transcript: before.transcript })
    })

    it('aborts, reverting profile, Run links and chat, when the journal shows input pending', async () => {
      await seedJournal()
      await withTestAgentSessionDatabase(chatDirectory(), (db) =>
        db
          .prepare(
            `INSERT INTO journal_submission_attempts
              (session_id, epoch, message_id, attempt_sequence, attempt_index, current, item_id,
               ordinal, submitted_at, fingerprint, dispatch_state, payload_json)
             VALUES ('chat-history', 'epoch-1', 'm-1', 1, 0, 1, 'item-1', 1, 1, 'fp', 'pending', '{}')`
          )
          .run()
      )
      const before = await journal()
      await expect(
        makeController(store).updateSetup({ setupId: setupId(store), updates: { path: MOVED } })
      ).rejects.toThrow(/agent_session_relocation_busy:chat-history/)

      expect(repoPath(store)).toBe(OLD)
      expect(metaKeys(store)).toEqual([MAIN_OLD])
      expect(runLinks()).toEqual([`chat-settled=${MAIN_OLD}`, `pty-settled=${MAIN_OLD}`])
      expect(chatWorkspace()).toBe(MAIN_OLD)
      expect(await journal()).toEqual(before)
    })
  })

  describe('after a restart in the middle of a move', () => {
    it('keeps admission blocked and reverts the interrupted move deterministically', async () => {
      let healed = false
      vi.spyOn(store, 'flushPendingOrThrowAsync').mockRejectedValueOnce(new Error('disk full'))
      const interrupted = makeController(store, {
        openAgentSessionRecordStore: async () => ({
          listRecords: () => chatStore.listRecords(),
          relocateWorkspaces: async (host, moves, ids) => {
            if (moves[0][0] === MAIN_NEW && !healed) {
              throw new Error('journal writer down')
            }
            return chatStore.relocateWorkspaces(host, moves, ids)
          }
        })
      })
      await expect(
        interrupted.updateSetup({ setupId: setupId(store), updates: { path: MOVED } })
      ).rejects.toThrow(/relocation_blocked/)
      expect(readdirSync(intentDirectory())).toHaveLength(1)

      // The process dies here: memory is gone, the chat move is durable, the profile is not.
      relocationAdmissionFence.release('repo-1')
      await closeTestAgentSessionRecordStores()
      await closeTestStores()
      store = createStore()
      chatStore = await openTestAgentSessionRecordStore(chatDirectory())
      expect(repoPath(store)).toBe(OLD)
      expect(chatWorkspace()).toBe(MAIN_NEW)

      const restarted = makeController(store)
      await restarted.whenRelocationIntentsReady()
      for (const id of [MAIN_OLD, MAIN_NEW]) {
        await expect(reserveTestChat(chatStore, 'chat-after-restart', chatAt(id))).rejects.toThrow(
          /relocation_blocked:.*cut short by a restart/s
        )
      }
      await expect(
        restarted.updateSetup({ setupId: setupId(store), updates: { path: MOVED } })
      ).rejects.toThrow(/relocation_blocked/)

      healed = true
      await restarted.updateSetup({ setupId: setupId(store), updates: { path: OLD } })

      expect(chatWorkspace()).toBe(MAIN_OLD)
      expect(runLinks()).toEqual([`chat-settled=${MAIN_OLD}`, `pty-settled=${MAIN_OLD}`])
      expect(readdirSync(intentDirectory())).toEqual([])
      await expect(
        reserveTestChat(chatStore, 'chat-after-recovery', chatAt(MAIN_NEW))
      ).resolves.toBeDefined()
    })
  })

  describe('when the interrupted move left an unreadable journal file', () => {
    it('stays blocked with a diagnosis, then reverts after a validated restore', async () => {
      vi.spyOn(store, 'flushPendingOrThrowAsync').mockRejectedValueOnce(new Error('disk full'))
      let healed = false
      const interrupted = makeController(store, {
        openAgentSessionRecordStore: async () => ({
          listRecords: () => chatStore.listRecords(),
          relocateWorkspaces: async (host, moves, ids) => {
            if (moves[0][0] === MAIN_NEW && !healed) {
              throw new Error('journal writer down')
            }
            return chatStore.relocateWorkspaces(host, moves, ids)
          }
        })
      })
      await expect(
        interrupted.updateSetup({ setupId: setupId(store), updates: { path: MOVED } })
      ).rejects.toThrow(/relocation_blocked/)
      const file = join(intentDirectory(), readdirSync(intentDirectory())[0]!)
      const backup = join(testState.dir, 'operator-copy.json')
      copyFileSync(file, backup)
      const inbox = join(intentDirectory(), 'restore', basename(file))
      writeFileSync(file, '{ truncated')

      relocationAdmissionFence.release('repo-1')
      await closeTestAgentSessionRecordStores()
      await closeTestStores()
      store = createStore()
      chatStore = await openTestAgentSessionRecordStore(chatDirectory())
      const restarted = makeController(store)
      await restarted.whenRelocationIntentsReady()

      await expect(
        reserveTestChat(chatStore, 'chat-while-unreadable', chatAt(MAIN_OLD))
      ).rejects.toThrow(/relocation_blocked:.*is unreadable/s)
      await expect(
        restarted.updateSetup({ setupId: setupId(store), updates: { path: OLD } })
      ).rejects.toThrow(/relocation_blocked:.*drop it at/s)
      expect(chatWorkspace()).toBe(MAIN_NEW)

      mkdirSync(dirname(inbox), { recursive: true })
      copyFileSync(backup, inbox)
      healed = true
      await restarted.updateSetup({ setupId: setupId(store), updates: { path: OLD } })
      expect(existsSync(inbox)).toBe(false)
      expect(
        readFileSync(
          join(
            intentDirectory(),
            'quarantine',
            readdirSync(join(intentDirectory(), 'quarantine')).find((n) => n.endsWith('.rejected'))!
          ),
          'utf8'
        )
      ).toBe('{ truncated')

      expect(chatWorkspace()).toBe(MAIN_OLD)
      expect(runLinks()).toEqual([`chat-settled=${MAIN_OLD}`, `pty-settled=${MAIN_OLD}`])
      await expect(
        reserveTestChat(chatStore, 'chat-after-restore', chatAt(MAIN_NEW))
      ).resolves.toBeDefined()
    })
  })

  it('ignores relocation roots a caller tries to inject', async () => {
    const child = `repo-1::${join(testState.dir, 'children')}/feature`
    store.setWorktreeMeta(hostWorktreeTarget({ id: child, hostId: 'local' }), { hostId: 'local' })
    await makeController(store).updateSetup({
      setupId: setupId(store),
      updates: {
        path: MOVED,
        relocationRoots: [{ from: join(testState.dir, 'children'), to: '/elsewhere' }]
      }
    })
    expect(metaKeys(store).sort()).toEqual([MAIN_NEW, child].sort())
  })

  describe('workspaces under the default workspace root', () => {
    let childOld: string
    let childNew: string

    beforeEach(() => {
      const workspaceDir = join(testState.dir, 'ws')
      store.updateSettings({ workspaceDir, nestWorkspaces: true })
      childOld = `repo-1::${join(workspaceDir, 'old-name', 'feature')}`
      childNew = `repo-1::${join(workspaceDir, 'new-name', 'feature')}`
      store.setWorktreeMeta(hostWorktreeTarget({ id: childOld, hostId: 'local' }), {
        hostId: 'local',
        instanceId: 'inst-child'
      })
    })

    // A real linked worktree of the moved checkout, created at the old folder.
    function linkedWorktreeAtOldFolder(): void {
      const git = (...args: string[]): void => {
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: MOVED })
      }
      git('commit', '-q', '--allow-empty', '-m', 'init')
      mkdirSync(join(testState.dir, 'ws', 'old-name'), { recursive: true })
      git(
        'worktree',
        'add',
        '-q',
        '-b',
        'feature',
        join(testState.dir, 'ws', 'old-name', 'feature')
      )
    }

    it('re-keys them when the disk shows their folder moved with the checkout', async () => {
      linkedWorktreeAtOldFolder()
      renameSync(join(testState.dir, 'ws', 'old-name'), join(testState.dir, 'ws', 'new-name'))
      db.prepare(
        `INSERT INTO worker_dispatches (dispatch_id, state, worktree_id) VALUES ('child-run', 'succeeded', ?)`
      ).run(childOld)

      await makeController(store).updateSetup({ setupId: setupId(store), updates: { path: MOVED } })

      expect(metaKeys(store).sort()).toEqual([MAIN_NEW, childNew].sort())
      expect(store.getAllWorktreeMeta()[childNew].instanceId).toBe('inst-child')
      expect(runLinks()).toContain(`child-run=${childNew}`)
    })

    it('leaves them alone while the old folder is still on disk', async () => {
      linkedWorktreeAtOldFolder()
      mkdirSync(join(testState.dir, 'ws', 'new-name'), { recursive: true })

      await makeController(store).updateSetup({ setupId: setupId(store), updates: { path: MOVED } })

      expect(metaKeys(store).sort()).toEqual([MAIN_NEW, childOld].sort())
    })
  })
})
