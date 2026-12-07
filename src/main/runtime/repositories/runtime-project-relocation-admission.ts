import { isFinalAutomationRunStatus } from '../../../shared/automations/history/automation-run'
import { getRepoExecutionHostId } from '../../../shared/execution-host/execution-host'
import type { RuntimeStore } from '../construction/runtime-store-contract'
import type {
  PendingRelocation,
  ProjectSetupRelocationDependencies
} from './runtime-project-setup-relocation'

export async function assertRelocationSafe(
  deps: ProjectSetupRelocationDependencies,
  relocation: PendingRelocation,
  store: RuntimeStore
): Promise<void> {
  const repo = deps.listRepos().find((candidate) => candidate.id === relocation.repoId)
  if (!repo || deps.countLiveTerminalsForRepo(repo) > 0) {
    throw new Error(
      'Repo relocation refused: live terminals exist or the repo cannot be inspected.'
    )
  }
  if (!store.listAutomationRuns) {
    throw new Error('Repo relocation refused: automation runs cannot be inspected.')
  }
  const activeRuns = store
    .listAutomationRuns()
    .filter(
      (run) =>
        !isFinalAutomationRunStatus(run.status) &&
        ((run.workspaceId && relocation.worktreeIdMap.has(run.workspaceId)) ||
          (run.runContext?.repoId === repo.id &&
            run.runContext.hostId === getRepoExecutionHostId(repo)))
    )
  if (activeRuns.length > 0) {
    throw new Error('Repo relocation refused: automation runs are still active in this repo.')
  }
  await deps.runLinks?.assertNoLiveWorkers(relocation.worktreeIdMap)
  if (!deps.chats) {
    // Fail closed: without the chat journal's view, a move could orphan chat links unseen.
    throw new Error(
      'Repo relocation refused: this runtime cannot inspect chat sessions in the moved workspaces.'
    )
  }
  const { running, settled } = await deps.chats.inspect([...relocation.worktreeIdMap.keys()])
  relocation.chatSessionIds = settled
  if (running.length > 0) {
    throw new Error(
      `Repo relocation refused: chat sessions still running in the moved workspaces (${running.join(', ')}).`
    )
  }
  if (settled.length > 0 && !deps.chats.relocate) {
    throw new Error(
      `Repo relocation refused: ${settled.length} settled chat session(s) would lose their workspace link and this runtime cannot re-point them.`
    )
  }
}
