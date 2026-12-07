import { stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Repo } from '../../../shared/repository/repo-types'
import { getRepoRoutingConnectionId } from '../../../shared/execution-host/execution-host'
import {
  computeWorktreePath,
  getWorktreePathSettings,
  hasRepoWorktreeBasePath
} from '../../ipc/worktrees/paths/worktree-logic'
import { getWorktreeMirrorDistro } from '../../workspaces/execution-host/project-runtime-git-options'
import type { RelocationRoot } from '../../persistence/tracking-repos/repo-relocation-roots'
import type { RuntimeStore } from '../construction/runtime-store-contract'

async function isExistingDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/** Default-layout workspaces move with the checkout only when the disk shows that they did. */
export async function defaultWorkspaceRelocationRoots(
  store: RuntimeStore,
  repo: Repo,
  newPath: string
): Promise<RelocationRoot[]> {
  if (getRepoRoutingConnectionId(repo) || hasRepoWorktreeBasePath(repo) || !store.getSettings) {
    return []
  }
  const settings = store.getSettings()
  const distro = getWorktreeMirrorDistro(store, repo)
  // The repo's own workspace folder: `<root>/<repo name>` when nested, else the shared root.
  const folderOf = (path: string, repoForPath: Repo): string =>
    dirname(
      computeWorktreePath('workspace', path, getWorktreePathSettings(repoForPath, settings, distro))
    )
  const oldRoot = folderOf(repo.path, repo)
  const newRoot = folderOf(newPath, { ...repo, path: newPath })
  return oldRoot !== newRoot &&
    !(await isExistingDirectory(oldRoot)) &&
    (await isExistingDirectory(newRoot))
    ? [{ from: oldRoot, to: newRoot }]
    : []
}
