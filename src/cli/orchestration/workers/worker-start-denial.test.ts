import { expect, it } from 'vitest'
import { WORKER_START_VIEW } from './worker-start-agent-view'
import { formatWorkerStart } from './worker-output'

it('shows a denial in both receipt views', () => {
  const receipt = {
    taskId: 'task-1',
    dispatchId: 'dispatch-1',
    state: 'failed',
    blockedReason: 'denied_by_plugin',
    blockedBy: { event: 'agent.launch.before', pluginKey: 'guard', reason: 'policy' }
  }
  expect(WORKER_START_VIEW.fields(receipt)).toMatchObject({
    blockedReason: 'denied_by_plugin',
    blockedBy: { pluginKey: 'guard', reason: 'policy' }
  })
  expect(formatWorkerStart(receipt)).toContain('Blocked reason: denied_by_plugin')
  expect(formatWorkerStart(receipt)).toContain('"pluginKey":"guard"')
})
