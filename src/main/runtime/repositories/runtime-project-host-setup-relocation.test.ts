import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeTestStores, createStore, testState } from '../../persistence/persistence-test-harness'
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
vi.mock('../../webhooks/webhook-rule-check', () => ({}))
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
    enqueueRepositoryMetadata: vi.fn(),
    resolveRepositoryMetadata: vi.fn().mockResolvedValue(true),
    countLiveTerminalsForRepo: () => 0,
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
    expect(String((outcome as Error).message)).toMatch(/could not be fully reverted/)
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
