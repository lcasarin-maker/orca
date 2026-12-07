import type { WorkspaceRunContext } from '../../../shared/work-items/task-source-context'
import { composeWorktreeId } from '../../../shared/worktree/id'
import { relocationAdmissionFence } from '../../runtime/relocation-admission-fence'

export function assertAutomationRelocationAdmitted(target: {
  workspaceId?: string | null
  runContext?: WorkspaceRunContext | null
}): void {
  if (target.workspaceId) {
    relocationAdmissionFence.assertAdmitted(target.workspaceId)
  }
  if (target.runContext) {
    relocationAdmissionFence.assertAdmitted(
      composeWorktreeId(target.runContext.repoId, target.runContext.path)
    )
  }
}
