import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PersistedState } from '../../../shared/orca-profiles/persisted-state-types'
import type { Repo } from '../../../shared/repository/repo-types'
import type { WorktreeMeta } from '../../../shared/worktree/meta-types'
import type { ProjectHostSetup } from '../../../shared/project/project-types'
import { getDefaultPersistedState } from '../../../shared/orca-profiles/constants'
import { makeTerminalTab } from '../persistence-session-fixtures'
import { assertLocalRelocationDestination } from './repo-relocation-destination'
import { withTrustedRelocationRevert } from './repo-relocation-roots'
import { relocateRepoPath } from './repo-path-relocation'
import { ProjectHostSetupPersistenceOperations } from './project-host-setup-update'

const OLD = '/work/old-name'
const NEW = '/work/new-name'
const MAIN_OLD = `repo-1::${OLD}`
const MAIN_NEW = `repo-1::${NEW}`
const BASE_OLD = '/orca/ws/old-name'
const BASE_NEW = '/orca/ws/new-name'

function repo(overrides: Partial<Repo> = {}): Repo {
  return {
    id: 'repo-1',
    path: OLD,
    displayName: 'Argo',
    badgeColor: '#000',
    addedAt: 1,
    ...overrides
  }
}

function setup(overrides: Partial<ProjectHostSetup> = {}): ProjectHostSetup {
  return {
    id: 'setup-1',
    projectId: 'github:acme/argo',
    hostId: 'local',
    repoId: 'repo-1',
    path: OLD,
    displayName: 'Argo',
    setupState: 'ready',
    setupMethod: 'legacy-repo',
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  }
}

const meta = (instanceId: string): WorktreeMeta => ({
  instanceId,
  displayName: 'w',
  comment: '',
  linkedIssue: null,
  linkedPR: null,
  linkedLinearIssue: null,
  isArchived: false,
  isUnread: false,
  isPinned: false,
  sortOrder: 0,
  lastActivityAt: 0
})

// Only the slices relocation reads or rewrites; the rest of PersistedState is irrelevant here.
function buildState(): PersistedState {
  const state = getDefaultPersistedState('/home/user')
  const child = `repo-1::${BASE_OLD}/feature`
  const sibling = 'repo-1::/elsewhere/keep'
  state.repos = [repo()]
  state.projects = [
    {
      id: 'github:acme/argo',
      displayName: 'Argo',
      badgeColor: '#000',
      sourceRepoIds: ['repo-1'],
      createdAt: 1,
      updatedAt: 1
    }
  ]
  state.projectHostSetups = [setup()]
  state.worktreeMeta = {
    [MAIN_OLD]: meta('inst-main'),
    [child]: meta('inst-child'),
    [sibling]: meta('inst-sibling')
  }
  state.worktreeLineageById = {
    [child]: {
      worktreeId: child,
      worktreeInstanceId: 'inst-child',
      parentWorktreeId: MAIN_OLD,
      parentWorktreeInstanceId: 'inst-main',
      origin: 'manual',
      capture: { source: 'manual-action', confidence: 'explicit' },
      orchestrationRunId: 'run-42',
      createdAt: 1
    }
  }
  state.workspaceSession = {
    ...state.workspaceSession,
    activeWorktreeId: MAIN_OLD,
    tabsByWorktree: {
      [MAIN_OLD]: [makeTerminalTab({ id: 'tab-1', worktreeId: MAIN_OLD })],
      [child]: [makeTerminalTab({ id: 'tab-2', worktreeId: child })]
    }
  }
  return state
}

describe('relocateRepoPath', () => {
  it('keeps repo id, project and workspace identity while re-keying main and external workspaces', () => {
    const state = buildState()
    const relocation = relocateRepoPath(state, repo(), NEW, {
      externalRoots: [{ from: BASE_OLD, to: BASE_NEW }]
    })
    const childNew = `repo-1::${BASE_NEW}/feature`
    expect(state.repos[0].id).toBe('repo-1')
    expect(state.repos[0].path).toBe(NEW)
    expect(state.projectHostSetups[0].path).toBe(NEW)
    expect(state.projects[0].sourceRepoIds).toEqual(['repo-1'])
    expect(Object.keys(state.worktreeMeta).sort()).toEqual(
      [MAIN_NEW, childNew, 'repo-1::/elsewhere/keep'].sort()
    )
    expect(state.worktreeMeta[MAIN_NEW].instanceId).toBe('inst-main')
    expect(state.worktreeMeta[MAIN_NEW].priorWorktreeIds).toEqual([MAIN_OLD])
    expect(state.worktreeLineageById[childNew].parentWorktreeId).toBe(MAIN_NEW)
    expect(state.worktreeLineageById[childNew].orchestrationRunId).toBe('run-42')
    expect(state.workspaceSession.activeWorktreeId).toBe(MAIN_NEW)
    expect(Object.keys(state.workspaceSession.tabsByWorktree).sort()).toEqual(
      [MAIN_NEW, childNew].sort()
    )
    expect(relocation.worktreeIdMap.get(MAIN_OLD)).toBe(MAIN_NEW)
  })

  it('is reversible by relocating back', () => {
    const state = buildState()
    const before = structuredClone(state)
    relocateRepoPath(state, repo(), NEW, { externalRoots: [{ from: BASE_OLD, to: BASE_NEW }] })
    relocateRepoPath(state, repo({ path: NEW }), OLD, {
      externalRoots: [{ from: BASE_NEW, to: BASE_OLD }]
    })
    expect(state.repos).toEqual(before.repos)
    expect(state.workspaceSession).toEqual(before.workspaceSession)
    expect(Object.keys(state.worktreeMeta).sort()).toEqual(Object.keys(before.worktreeMeta).sort())
    expect(state.worktreeMeta[MAIN_OLD].instanceId).toBe('inst-main')
    expect(state.worktreeMeta[MAIN_OLD].priorWorktreeIds).toEqual([MAIN_NEW])
  })

  it('moves the canonical locator alias for every re-keyed workspace', () => {
    const state = buildState()
    const moved: string[] = []
    relocateRepoPath(state, repo(), NEW, {
      migrateWorktreeLocator: (oldId, newId) => {
        moved.push(`${oldId}>${newId}`)
        return true
      }
    })
    expect(moved).toEqual([`${MAIN_OLD}>${MAIN_NEW}`])
  })

  it('rollback() restores every touched slice', () => {
    const state = buildState()
    const before = structuredClone(state)
    relocateRepoPath(state, repo(), NEW).rollback()
    expect(state.repos).toEqual(before.repos)
    expect(state.worktreeMeta).toEqual(before.worktreeMeta)
    expect(state.workspaceSession).toEqual(before.workspaceSession)
    expect(state.projectHostSetups).toEqual(before.projectHostSetups)
  })

  it.each([
    [
      'occupied by another repo',
      (s: PersistedState) => s.repos.push(repo({ id: 'repo-2', path: NEW })),
      NEW
    ],
    [
      'occupied by an independent setup',
      (s: PersistedState) => s.projectHostSetups.push(setup({ id: 's2', repoId: '', path: NEW })),
      NEW
    ],
    [
      'destination workspace already has metadata',
      (s: PersistedState) => {
        s.worktreeMeta[MAIN_NEW] = meta('stale')
      },
      NEW
    ],
    ['relative path', () => {}, 'relative/dir'],
    ['nested inside the old path', () => {}, `${OLD}/inner`]
  ])('rejects %s without touching state', (_name, arrange, path) => {
    const state = buildState()
    arrange(state)
    const before = structuredClone(state)
    expect(() => relocateRepoPath(state, repo(), path)).toThrow()
    expect(state).toEqual(before)
  })

  it('rejects an unknown repo id', () => {
    const state = buildState()
    expect(() => relocateRepoPath(state, repo({ id: 'repo-ghost' }), NEW)).toThrow(/not found/)
  })

  it('restores all slices when a later step fails midway', () => {
    const state = buildState()
    const before = structuredClone(state)
    // Writing the host partitions fails after the repo row and workspace keys already moved.
    const hostSessions = { local: { tabsByWorktree: { [MAIN_OLD]: [] } } }
    Object.defineProperty(state, 'workspaceSessionsByHostId', {
      configurable: true,
      get: () => hostSessions,
      set: () => {
        if (state.repos[0].path === NEW) {
          throw new Error('boom')
        }
      }
    })
    expect(() => relocateRepoPath(state, repo(), NEW)).toThrow('boom')
    Reflect.deleteProperty(state, 'workspaceSessionsByHostId')
    expect(state.repos).toEqual(before.repos)
    expect(state.worktreeMeta).toEqual(before.worktreeMeta)
    expect(state.projectHostSetups).toEqual(before.projectHostSetups)
    expect(state.workspaceSession).toEqual(before.workspaceSession)
  })
})

describe('setup-update on a repo-backed setup', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orca-relocate-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  function gitCheckout(path: string, remote: string): void {
    mkdirSync(path, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: path })
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: path })
  }

  const remote = { canonicalKey: 'github.com/acme/argo', remoteName: 'origin', remoteUrl: '' }

  it('refuses a missing, non-git, or foreign-remote destination', async () => {
    const stored = repo({ path: join(dir, 'old'), gitRemoteIdentity: remote })
    await expect(assertLocalRelocationDestination(stored, join(dir, 'missing'))).rejects.toThrow(
      /not an existing directory/
    )
    mkdirSync(join(dir, 'plain'))
    await expect(assertLocalRelocationDestination(stored, join(dir, 'plain'))).rejects.toThrow(
      /no \.git/
    )
    gitCheckout(join(dir, 'foreign'), 'https://github.com/other/thing.git')
    await expect(assertLocalRelocationDestination(stored, join(dir, 'foreign'))).rejects.toThrow(
      /different Git repository/
    )
  })

  it('accepts the moved checkout: old directory gone, same remote', async () => {
    gitCheckout(join(dir, 'moved'), 'https://github.com/acme/argo.git')
    const stored = repo({ path: join(dir, 'old'), gitRemoteIdentity: remote })
    await expect(
      assertLocalRelocationDestination(stored, join(dir, 'moved'))
    ).resolves.toBeUndefined()
  })

  it('refuses a clone made beside the still-present registered checkout, and a symlink to it', async () => {
    gitCheckout(join(dir, 'old'), 'https://github.com/acme/argo.git')
    gitCheckout(join(dir, 'clone'), 'https://github.com/acme/argo.git')
    symlinkSync(join(dir, 'old'), join(dir, 'alias'))
    const stored = repo({ path: join(dir, 'old'), gitRemoteIdentity: remote })
    await expect(assertLocalRelocationDestination(stored, join(dir, 'clone'))).rejects.toThrow(
      /copy or clone/
    )
    await expect(assertLocalRelocationDestination(stored, join(dir, 'alias'))).rejects.toThrow(
      /symlink/
    )
  })

  it('refuses a fresh clone that does not know a registered linked workspace', async () => {
    const stored = repo({ path: join(dir, 'old'), gitRemoteIdentity: remote })
    const linked = join(dir, 'linked')
    gitCheckout(join(dir, 'fresh'), 'https://github.com/acme/argo.git')
    mkdirSync(linked)
    await expect(
      assertLocalRelocationDestination(stored, join(dir, 'fresh'), [
        { before: linked, after: linked }
      ])
    ).rejects.toThrow(/does not know the registered workspace/)
  })

  it('accepts a moved checkout that still lists its linked workspace', async () => {
    const stored = repo({ path: join(dir, 'old'), gitRemoteIdentity: remote })
    const moved = join(dir, 'moved')
    const linked = join(dir, 'linked')
    gitCheckout(moved, 'https://github.com/acme/argo.git')
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'i'],
      { cwd: moved }
    )
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'feature', linked], { cwd: moved })
    await expect(
      assertLocalRelocationDestination(stored, moved, [{ before: linked, after: linked }])
    ).resolves.toBeUndefined()
  })

  it('cannot tell a fresh clone from the moved checkout when no linked workspace exists', async () => {
    const stored = repo({ path: join(dir, 'old'), gitRemoteIdentity: remote })
    gitCheckout(join(dir, 'fresh'), 'https://github.com/acme/argo.git')
    // Measured limit: git state alone proves nothing here, so this passes.
    await expect(
      assertLocalRelocationDestination(stored, join(dir, 'fresh'))
    ).resolves.toBeUndefined()
  })

  it('refuses a remote when none is stored, and skips the disk proof only inside a trusted revert', async () => {
    gitCheckout(join(dir, 'moved'), 'https://github.com/acme/argo.git')
    const stored = repo({ path: join(dir, 'old') })
    await expect(assertLocalRelocationDestination(stored, join(dir, 'moved'))).rejects.toThrow(
      /different Git repository/
    )
    await expect(assertLocalRelocationDestination(stored, join(dir, 'gone'))).rejects.toThrow()
    await expect(
      withTrustedRelocationRevert(() => assertLocalRelocationDestination(stored, join(dir, 'gone')))
    ).resolves.toBeUndefined()
  })

  it('validates the whole request before mutating: path plus an unavailable setupState', () => {
    const state = buildState()
    const before = structuredClone(state)
    const operations = new ProjectHostSetupPersistenceOperations({
      state,
      updateRepo: () => null,
      scheduleSave: () => {}
    })
    writeFileSync(join(dir, 'f'), '')
    expect(() =>
      operations.updateRepoBackedProjectHostSetup(state.projectHostSetups[0], repo(), {
        path: dir,
        setupState: 'error'
      })
    ).toThrow(/unavailable/)
    expect(state).toEqual(before)
  })

  it('rolls the relocation back when the post-write update fails', () => {
    const state = buildState()
    const before = structuredClone(state)
    gitCheckout(join(dir, 'moved'), 'https://github.com/acme/argo.git')
    state.repos[0].gitRemoteIdentity = remote
    before.repos[0].gitRemoteIdentity = remote
    const operations = new ProjectHostSetupPersistenceOperations({
      state,
      updateRepo: () => null,
      scheduleSave: () => {}
    })
    expect(() =>
      operations.updateRepoBackedProjectHostSetup(state.projectHostSetups[0], state.repos[0], {
        path: join(dir, 'moved'),
        relocationRoots: []
      })
    ).toThrow(/disappeared/)
    expect(state).toEqual(before)
  })

  it('refuses a path change that did not come through the runtime relocation', () => {
    const state = buildState()
    gitCheckout(join(dir, 'moved'), 'https://github.com/acme/argo.git')
    state.repos[0].gitRemoteIdentity = remote
    const before = structuredClone(state)
    const operations = new ProjectHostSetupPersistenceOperations({
      state,
      updateRepo: () => state.repos[0],
      scheduleSave: () => {}
    })
    expect(() =>
      operations.updateRepoBackedProjectHostSetup(state.projectHostSetups[0], state.repos[0], {
        path: join(dir, 'moved')
      })
    ).toThrow(/orca project setup-update/)
    expect(state).toEqual(before)
  })

  it('refuses to move a project on an SSH host before mutating', () => {
    const state = buildState()
    state.repos[0].connectionId = 'build-box'
    const before = structuredClone(state)
    const operations = new ProjectHostSetupPersistenceOperations({
      state,
      updateRepo: () => state.repos[0],
      scheduleSave: () => {}
    })
    expect(() =>
      operations.updateRepoBackedProjectHostSetup(state.projectHostSetups[0], state.repos[0], {
        path: NEW,
        relocationRoots: []
      })
    ).toThrow(/SSH host is not supported/)
    expect(state).toEqual(before)
  })

  it('re-keys workspaces under the old worktree base when path and worktreeBasePath move together', () => {
    const state = buildState()
    gitCheckout(join(dir, 'moved'), 'https://github.com/acme/argo.git')
    state.repos[0].gitRemoteIdentity = remote
    state.repos[0].worktreeBasePath = BASE_OLD
    const saved: string[] = []
    const locators: string[] = []
    const operations = new ProjectHostSetupPersistenceOperations({
      state,
      updateRepo: (_target, patch) => Object.assign(state.repos[0], patch),
      scheduleSave: (domains) => saved.push(...(domains ?? [])),
      migrateWorktreeLocator: (_state, oldId, newId) => {
        locators.push(`${oldId}>${newId}`)
        return true
      }
    })
    const moved = join(dir, 'moved')
    const result = operations.updateRepoBackedProjectHostSetup(
      state.projectHostSetups[0],
      state.repos[0],
      { path: moved, worktreeBasePath: BASE_NEW, relocationRoots: [] }
    )
    expect(result?.repo.path).toBe(moved)
    expect(result?.setup.path).toBe(moved)
    expect(`repo-1::${BASE_NEW}/feature` in state.worktreeMeta).toBe(true)
    expect(`repo-1::${BASE_OLD}/feature` in state.worktreeMeta).toBe(false)
    expect(`repo-1::${moved}` in state.worktreeMeta).toBe(true)
    expect(locators).toContain(`${MAIN_OLD}>repo-1::${moved}`)
    // The save must cover what relocation rewrote, not only the repo rows.
    expect(saved).toContain('worktreeMeta')
    expect(saved).toContain('workspaceSession')
    expect(saved).toContain('worktreeLineageById')
    expect(saved).toContain('ui')
  })
})
