import type { AgentSessionExecutionLocation } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import { claudeProviderHandle } from '../../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle-encoding'
import type { AgentSessionRecordStore } from './agent-session-record-store'

export const FIXTURE_NOW = 1_800_000_000_000
const NOW = FIXTURE_NOW

let counter = 0

export async function reserveTestChat(
  store: AgentSessionRecordStore,
  sessionId: string,
  location: AgentSessionExecutionLocation
) {
  counter += 1
  const request = {
    sessionId,
    location,
    provider: 'claude',
    accountHome: { variable: 'CLAUDE_CONFIG_DIR' as const, path: '/home/dev/.claude-work' },
    expectedFence: null,
    spawnToken: `spawn-${sessionId}`,
    claimKeyId: `key-${sessionId}`,
    handoffOperationId: null,
    probe: { outcome: 'indeterminate' as const, reason: 'no answer' },
    operation: {
      callerKey: 'client-1',
      operationId: `${NOW}-${String(counter).padStart(32, '0')}`,
      fingerprint: `fp-${sessionId}`
    },
    now: NOW
  }
  return store.reserveOwner(request)
}

/** A chat that ran and is now released: what the real cut calls a settled chat. */
export async function settleTestChat(
  store: AgentSessionRecordStore,
  sessionId: string,
  location: AgentSessionExecutionLocation
): Promise<void> {
  const reserved = await reserveTestChat(store, sessionId, location)
  const fence = reserved.record.lease.runtimeFence
  await store.commitProcessIdentity({
    sessionId,
    fence,
    process: {
      hostId: 'local',
      pid: 4242,
      processStartTimeMs: 1_700_000_000_000,
      spawnToken: `spawn-${sessionId}`
    },
    now: NOW
  })
  await store.proveOwner({
    sessionId,
    fence,
    link: {
      linkId: `link-${sessionId}`,
      handle: claudeProviderHandle(`provider-${sessionId}`, 'leaf-1'),
      origin: 'created',
      mintedAtFence: fence,
      observedAt: NOW
    },
    now: NOW
  })
  await store.evictProvenDeadOwner({
    sessionId,
    expectedFence: fence,
    probe: { outcome: 'pid-absent' },
    now: NOW + 3_600_000
  })
}
