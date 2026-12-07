import { describe, expect, it } from 'vitest'
import type { AgentJournalRenderItem } from '../../../../../../shared/agent-session/journal/agent-session-journal-types'
import { AgentJournalItemBodySchema } from '../../../../../../shared/agent-session/journal/agent-session-journal-schemas'
import { oversizedHistoryItem } from '../agent-session-history-page-bounds'

function message(deviceId: string): AgentJournalRenderItem {
  return {
    itemId: 'item',
    revision: 1,
    sequence: 7,
    observedAt: 1,
    body: {
      kind: 'message',
      role: 'user',
      blocks: [{ type: 'text', text: 'x'.repeat(1000000) }],
      typedBy: { by: 'device', deviceId }
    }
  }
}

describe('oversized history provenance', () => {
  it('retains authorship, omission, and original size when a marker is replaced again', () => {
    const source = message('device')
    const first = oversizedHistoryItem(source)
    expect(oversizedHistoryItem(first).body).toMatchObject({
      typedBy: { by: 'device', deviceId: 'device' },
      originalBytes: 1000181
    })
    const missing = oversizedHistoryItem(
      { ...source, body: undefined },
      { originalBytes: 1000000, typedByOmitted: true }
    )
    expect(oversizedHistoryItem(missing).body).toMatchObject({
      typedByOmitted: true,
      originalBytes: 1000000
    })
  })

  it('does not call the size of an already shortened item its original size', () => {
    const marker = oversizedHistoryItem({ ...message('device'), shortened: true })
    expect(marker.body).not.toHaveProperty('originalBytes')
  })
  it('accepts a newer host provenance kind in a status marker', () => {
    expect(
      AgentJournalItemBodySchema.safeParse({
        kind: 'status',
        text: 'unavailable',
        typedBy: { by: 'future-device' }
      }).success
    ).toBe(true)
  })
})
