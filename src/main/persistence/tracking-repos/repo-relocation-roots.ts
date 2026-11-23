import type { Repo } from '../../../shared/repository/repo-types'
import {
  isPathInsideOrEqual,
  isRuntimePathAbsolute
} from '../../../shared/file-access/cross-platform-path'
import { getRepoIdFromWorktreeId, rewriteWorktreeIdPath } from '../../../shared/worktree/id'

/** A directory tree that moves with the checkout but lives outside it (e.g. the worktree base folder). */
export type RelocationRoot = { from: string; to: string }

/** Checkout root first, then a changed absolute worktree base, then caller-proven extra roots. */
export function relocationRootsFor(
  repo: Pick<Repo, 'path' | 'worktreeBasePath'>,
  newPath: string,
  extra: { newWorktreeBasePath?: string; roots?: readonly RelocationRoot[] } = {}
): RelocationRoot[] {
  const oldBase = repo.worktreeBasePath
  const newBase = extra.newWorktreeBasePath
  const baseRoots =
    oldBase && newBase && isRuntimePathAbsolute(oldBase) && isRuntimePathAbsolute(newBase)
      ? [{ from: oldBase, to: newBase }]
      : []
  return [{ from: repo.path, to: newPath }, ...baseRoots, ...(extra.roots ?? [])].map((root) => ({
    from: trimTrailingSeparators(root.from),
    to: trimTrailingSeparators(root.to)
  }))
}

/** Old worktree id -> new id for this repo's ids under any moved root. */
export function mapRelocatedWorktreeIds(
  ids: Iterable<string>,
  repoId: string,
  roots: readonly RelocationRoot[]
): Map<string, string> {
  for (const root of roots) {
    if (!isRuntimePathAbsolute(root.from) || !isRuntimePathAbsolute(root.to)) {
      throw new Error('Relocation roots must be absolute paths.')
    }
  }
  const mapPath = mapPathThrough(roots)
  const map = new Map<string, string>()
  for (const id of ids) {
    const moved = rewriteWorktreeIdPath(id, mapPath)
    if (moved !== id && getRepoIdFromWorktreeId(id) === repoId) {
      map.set(id, moved)
    }
  }
  return map
}

export function mapPathThrough(roots: readonly RelocationRoot[]): (path: string) => string {
  return (path) => {
    const root = roots.find((candidate) => isPathInsideOrEqual(candidate.from, path))
    return root ? `${root.to}${path.slice(root.from.length)}` : path
  }
}

// Restoring a previous registry state must not need the old directory to still exist.
let trustedRevertDepth = 0

export function isTrustedRelocationRevert(): boolean {
  return trustedRevertDepth > 0
}

/** Runs a synchronous revert to a prior registry state, skipping the destination-on-disk proof. */
export function withTrustedRelocationRevert<T>(revert: () => T): T {
  trustedRevertDepth++
  try {
    return revert()
  } finally {
    trustedRevertDepth--
  }
}

export function trimTrailingSeparators(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  return trimmed === '' ? path : trimmed
}
