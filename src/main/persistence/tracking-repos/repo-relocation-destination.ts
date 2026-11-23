import { execFileSync } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { PersistedState } from '../../../shared/orca-profiles/persisted-state-types'
import type { Repo } from '../../../shared/repository/repo-types'
import { normalizeRuntimePathForComparison } from '../../../shared/file-access/cross-platform-path'
import { deriveGitRemoteIdentity } from '../../../shared/git/remotes/git-remote-identity'
import { splitWorktreeId } from '../../../shared/worktree/id'
import {
  isTrustedRelocationRevert,
  mapPathThrough,
  type RelocationRoot
} from './repo-relocation-roots'

const GIT_PROBE_TIMEOUT_MS = 5000

function gitProbe(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, {
      cwd,
      timeout: GIT_PROBE_TIMEOUT_MS,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
    })
  } catch {
    return null
  }
}

function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

export type LinkedWorktreeLocation = { before: string; after: string }

/** Registered non-main workspaces of this repo, as they sit now and where the relocation puts them. */
export function listLinkedWorktreeLocations(
  state: Pick<PersistedState, 'worktreeMeta'>,
  repo: Pick<Repo, 'id' | 'path'>,
  roots: readonly RelocationRoot[]
): LinkedWorktreeLocation[] {
  const mapPath = mapPathThrough(roots)
  const mainKey = normalizeRuntimePathForComparison(repo.path)
  return Object.keys(state.worktreeMeta).flatMap((id) => {
    const parsed = splitWorktreeId(id)
    if (!parsed || parsed.repoId !== repo.id || !parsed.worktreePath) {
      return []
    }
    if (normalizeRuntimePathForComparison(parsed.worktreePath) === mainKey) {
      return []
    }
    return [{ before: parsed.worktreePath, after: mapPath(parsed.worktreePath) }]
  })
}

/**
 * Local repos only: the destination must be a moved checkout, not a copy or a fresh clone.
 *  - an existing directory, and not the registered checkout reached through a symlink;
 *  - the registered checkout must be gone (a clone made beside it is a different checkout);
 *  - same Git remote identity (or none, when none is stored);
 *  - every registered linked workspace that exists on disk is still listed by the destination's
 *    `git worktree list`, which a fresh clone never knows.
 * Undecidable: a fresh clone of the same remote when the old checkout is gone and no linked
 * workspace is registered; git state alone cannot tell it from the moved checkout.
 * ponytail: sync git probes block the main thread up to 5 s each; move to an async controller
 * preflight when relocation gets a UI.
 */
export function assertLocalRelocationDestination(
  repo: Repo,
  newPath: string,
  linked: readonly LinkedWorktreeLocation[] = []
): void {
  if (repo.connectionId || isTrustedRelocationRevert()) {
    return
  }
  let isDirectory = false
  try {
    isDirectory = statSync(newPath).isDirectory()
  } catch {
    isDirectory = false
  }
  if (!isDirectory) {
    throw new Error(`Destination ${newPath} is not an existing directory.`)
  }
  const oldReal = realpathOrNull(repo.path)
  if (oldReal !== null) {
    throw new Error(
      oldReal === realpathOrNull(newPath)
        ? `Destination ${newPath} is the registered checkout reached through a symlink.`
        : `The registered checkout ${repo.path} still exists; ${newPath} is a copy or clone, not a move.`
    )
  }
  if (repo.kind === 'folder') {
    return
  }
  try {
    statSync(join(newPath, '.git'))
  } catch {
    throw new Error(`Destination ${newPath} is not a Git checkout (no .git).`)
  }
  const remotes = gitProbe(newPath, ['remote', '-v'])
  const found = remotes === null ? null : deriveGitRemoteIdentity(remotes)?.canonicalKey
  const stored = repo.gitRemoteIdentity?.canonicalKey
  if ((stored ?? null) !== (found ?? null)) {
    throw new Error(
      `Destination ${newPath} is a different Git repository (remote identity differs).`
    )
  }
  const present = linked.filter(
    (location) => realpathOrNull(location.before) ?? realpathOrNull(location.after)
  )
  if (present.length === 0) {
    return
  }
  const listed = new Set(
    (gitProbe(newPath, ['worktree', 'list', '--porcelain']) ?? '')
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => normalizeRuntimePathForComparison(line.slice('worktree '.length)))
  )
  const unknown = present.find(
    (location) =>
      !listed.has(normalizeRuntimePathForComparison(location.before)) &&
      !listed.has(normalizeRuntimePathForComparison(location.after))
  )
  if (unknown) {
    throw new Error(
      `Destination ${newPath} does not know the registered workspace ${unknown.after}; it is not the moved checkout.`
    )
  }
}
