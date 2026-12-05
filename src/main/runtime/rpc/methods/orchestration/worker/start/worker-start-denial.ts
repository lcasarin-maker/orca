import { PluginHookDeniedError } from '../../../../../../plugins/hooks/plugin-hook-dispatch'
import { replaceDispatchCapabilities } from '../../../../../orchestration/terminal-authority/views/worker-terminal-redaction'
import { redactString } from '../../../../../../../shared/observability/redactor'

export const scrubWorkerStartText = (text: string): string =>
  redactString(replaceDispatchCapabilities(text).value)

export function workerStartDenial(error: unknown) {
  if (!(error instanceof PluginHookDeniedError)) {
    return undefined
  }
  return {
    blockedReason: error.code,
    blockedBy: {
      event: error.data.event,
      pluginKey: scrubWorkerStartText(error.data.pluginKey),
      reason: scrubWorkerStartText(error.data.reason)
    }
  }
}
