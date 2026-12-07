import { expect, it } from 'vitest'
import { parseRemoteFederatedWorkerStartReceipt } from './federated-attach-receipt'
import { remoteWorkerStartDenial } from './federated-worker-start-receipts'

it('accepts older receipts, rejects malformed denials, and redacts remote denial details', () => {
  const old = parseRemoteFederatedWorkerStartReceipt({ dispatchId: 'dispatch-1', state: 'failed' })
  expect(remoteWorkerStartDenial(old)).toBeUndefined()
  expect(() =>
    parseRemoteFederatedWorkerStartReceipt({
      ...old,
      blockedReason: 'denied_by_plugin',
      blockedBy: { reason: 'policy' }
    })
  ).toThrow('invalid denial receipt')
  const token = `ghp_${'a1B2c3D4e5'.repeat(4)}`
  const remote = parseRemoteFederatedWorkerStartReceipt({
    ...old,
    blockedReason: 'denied_by_plugin',
    blockedBy: { event: 'agent.launch.before', pluginKey: 'guard', reason: token }
  })
  expect(remoteWorkerStartDenial(remote)).toMatchObject({
    blockedReason: 'denied_by_plugin',
    blockedBy: { event: 'agent.launch.before', pluginKey: 'guard' }
  })
  expect(JSON.stringify(remoteWorkerStartDenial(remote))).not.toContain(token)
})

it.each(['workspace.create.before', 'agent.prompt.before'])(
  'accepts a valid remote denial from %s',
  (event) => {
    const receipt = parseRemoteFederatedWorkerStartReceipt({
      dispatchId: 'dispatch-1',
      state: 'failed',
      blockedReason: 'denied_by_plugin',
      blockedBy: { event, pluginKey: 'guard', reason: 'policy' }
    })
    expect(remoteWorkerStartDenial(receipt)?.blockedBy.event).toBe(event)
  }
)
