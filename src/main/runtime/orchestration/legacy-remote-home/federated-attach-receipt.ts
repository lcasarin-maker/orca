import { isPluginHookName } from '../../../../shared/plugins/contributions/plugin-hook-contribution'
import type { OrchestrationWorkerLaunchReceipt } from '../../rpc/methods/orchestration/worker/start/launch/worker-launch-preferences'

export type RemoteFederatedWorkerStartReceipt = {
  dispatchId: string
  state: string
  runtimeEpoch?: string
  worktreeId?: string
  terminalHandle?: string
  setup?: { state: string }
  launch?: OrchestrationWorkerLaunchReceipt
  effects?: unknown[]
  residualResources?: unknown[]
  failedStage?: string
  lastError?: string
  blockedReason?: 'denied_by_plugin'
  blockedBy?: { event: string; pluginKey: string; reason: string }
}

export type ReadyRemoteFederatedWorkerStartReceipt = RemoteFederatedWorkerStartReceipt & {
  state: 'ready'
  runtimeEpoch: string
  worktreeId: string
  terminalHandle: string
}

export function parseRemoteFederatedWorkerStartReceipt(
  value: unknown
): RemoteFederatedWorkerStartReceipt {
  if (!isRecord(value) || !isNonEmptyString(value.dispatchId) || !isNonEmptyString(value.state)) {
    throw new Error('The worker server returned an invalid attachment receipt.')
  }
  if (
    value.state === 'ready' &&
    (!isNonEmptyString(value.runtimeEpoch) ||
      !isNonEmptyString(value.worktreeId) ||
      !isNonEmptyString(value.terminalHandle))
  ) {
    throw new Error('The worker server returned an invalid ready receipt.')
  }
  if (
    value.blockedReason !== undefined &&
    (value.blockedReason !== 'denied_by_plugin' ||
      !isRecord(value.blockedBy) ||
      typeof value.blockedBy.event !== 'string' ||
      !isPluginHookName(value.blockedBy.event) ||
      typeof value.blockedBy.pluginKey !== 'string' ||
      typeof value.blockedBy.reason !== 'string')
  ) {
    throw new Error('The worker server returned an invalid denial receipt.')
  }
  return value as RemoteFederatedWorkerStartReceipt
}

export function isReadyRemoteFederatedWorkerStartReceipt(
  receipt: RemoteFederatedWorkerStartReceipt
): receipt is ReadyRemoteFederatedWorkerStartReceipt {
  return receipt.state === 'ready'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}
