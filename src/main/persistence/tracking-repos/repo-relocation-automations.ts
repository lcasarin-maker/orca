import type { Automation } from '../../../shared/automations/automation-definition'
import type { AutomationRun } from '../../../shared/automations/history/automation-run'
import type { Repo } from '../../../shared/repository/repo-types'
import { getRepoExecutionHostId } from '../../../shared/execution-host/execution-host'
import { getRepoIdFromWorktreeId } from '../../../shared/worktree/id'
import type { WorkspaceRunContext } from '../../../shared/work-items/task-source-context'

export function relocationAutomationIds(
  repo: Repo,
  automations: readonly Automation[],
  runs: readonly AutomationRun[]
): string[] {
  const ids = new Set(
    automations
      .filter((automation) => automationBelongs(repo, automation))
      .map((automation) => automation.id)
  )
  return [
    ...automations
      .filter((automation) => ids.has(automation.id))
      .map((automation) => automation.workspaceId),
    ...runs
      .filter((run) =>
        run.runContext ? contextBelongs(repo, run.runContext) : ids.has(run.automationId)
      )
      .map((run) => run.workspaceId)
  ].filter((id): id is string => id !== null && id !== undefined)
}

function contextBelongs(repo: Repo, context: WorkspaceRunContext): boolean {
  return context.repoId === repo.id && context.hostId === getRepoExecutionHostId(repo)
}

function automationBelongs(repo: Repo, automation: Automation): boolean {
  if (automation.runContext) {
    return contextBelongs(repo, automation.runContext)
  }
  return (
    automation.executionTargetType === 'local' &&
    getRepoExecutionHostId(repo) === 'local' &&
    (automation.projectId === repo.id ||
      (automation.workspaceId !== null &&
        getRepoIdFromWorktreeId(automation.workspaceId) === repo.id))
  )
}

export function relocateAutomationWorkspaces(
  repo: Repo,
  automations: readonly Automation[],
  runs: readonly AutomationRun[],
  worktreeIdMap: ReadonlyMap<string, string>,
  mapPath: (path: string) => string
): { automations: Automation[]; runs: AutomationRun[] } {
  const owned = new Set(
    automations
      .filter((automation) => automationBelongs(repo, automation))
      .map((automation) => automation.id)
  )
  const move = <T extends { workspaceId: string | null; runContext?: WorkspaceRunContext | null }>(
    row: T
  ): T => ({
    ...row,
    workspaceId:
      row.workspaceId === null ? null : (worktreeIdMap.get(row.workspaceId) ?? row.workspaceId),
    ...(row.runContext && contextBelongs(repo, row.runContext)
      ? { runContext: { ...row.runContext, path: mapPath(row.runContext.path) } }
      : {})
  })
  return {
    automations: automations.map((row) => (owned.has(row.id) ? move(row) : row)),
    runs: runs.map((row) =>
      (row.runContext ? contextBelongs(repo, row.runContext) : owned.has(row.automationId))
        ? move(row)
        : row
    )
  }
}
