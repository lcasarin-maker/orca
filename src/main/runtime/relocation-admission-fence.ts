/**
 * Admission fence for a repo relocation. While a repo moves, workspace ids are in transit: a chat
 * or worker admitted at the old or the new id would leave the stores with mixed ids, or collide
 * with the inverse that reverts a failed move. Admission points call `assertAdmitted`; a relocation
 * that cannot finish or revert leaves the fence `blocked`, with its cause, until it is recovered.
 */
export type RelocationFenceEntry = {
  repoId: string
  workspaceIds: ReadonlySet<string>
  state: 'running' | 'blocked'
  /** Why the fence is held; for a blocked fence, what failed and what recovers it. */
  cause: string
}

const entries = new Map<string, RelocationFenceEntry>()
const terminalStarts = new Map<string, number>()
/** Set when the intent journal cannot be listed: no repo can be named, so every admission waits. */
let closedForAll: string | null = null
let activeScans = 0

export const relocationAdmissionFence = {
  acquire(repoId: string, workspaceIds: Iterable<string>): void {
    if (closedForAll || activeScans > 0) {
      throw new Error(`relocation_blocked:${closedForAll ?? 'intent scan in progress'}`)
    }
    const held = entries.get(repoId)
    if (held) {
      throw new Error(
        `relocation_${held.state === 'blocked' ? 'blocked' : 'in_progress'}:${held.cause}`
      )
    }
    const ids = new Set(workspaceIds)
    if ([...ids].some((id) => (terminalStarts.get(id) ?? 0) > 0)) {
      throw new Error(`relocation_in_progress: a terminal is starting in repo ${repoId}`)
    }
    entries.set(repoId, {
      repoId,
      workspaceIds: ids,
      state: 'running',
      cause: `repo ${repoId} is being relocated`
    })
  },
  beginScan(): () => void {
    activeScans += 1
    let finished = false
    return () => {
      if (!finished) {
        finished = true
        activeScans -= 1
      }
    }
  },
  restoreBlocked(repoId: string, workspaceIds: Iterable<string>, cause: string): void {
    const held = entries.get(repoId)
    entries.set(repoId, {
      repoId,
      workspaceIds: held?.workspaceIds ?? new Set(workspaceIds),
      state: 'blocked',
      cause
    })
  },
  block(repoId: string, cause: string): void {
    const held = entries.get(repoId)
    if (held) {
      entries.set(repoId, { ...held, state: 'blocked', cause })
    }
  },
  blockAll(cause: string): void {
    closedForAll = cause
  },
  releaseAll(): void {
    closedForAll = null
  },
  release(repoId: string): void {
    entries.delete(repoId)
  },
  get(repoId: string): RelocationFenceEntry | undefined {
    return entries.get(repoId)
  },
  /** Throws while `workspaceId` belongs to a relocation in flight or blocked. */
  assertAdmitted(workspaceId: string): void {
    if (closedForAll || activeScans > 0) {
      throw new Error(
        `relocation_blocked:${workspaceId}: ${closedForAll ?? 'intent scan in progress'}`
      )
    }
    for (const entry of entries.values()) {
      // A blocked repo may hold ids no one recorded (unreadable journal), so it fences the whole repo.
      if (
        entry.workspaceIds.has(workspaceId) ||
        (entry.state === 'blocked' && workspaceId.startsWith(`${entry.repoId}::`))
      ) {
        throw new Error(
          `relocation_${entry.state === 'blocked' ? 'blocked' : 'in_progress'}:${workspaceId}: ${entry.cause}`
        )
      }
    }
  },
  holdTerminal(workspaceId: string): () => void {
    this.assertAdmitted(workspaceId)
    terminalStarts.set(workspaceId, (terminalStarts.get(workspaceId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) {
        return
      }
      released = true
      const remaining = (terminalStarts.get(workspaceId) ?? 1) - 1
      if (remaining === 0) {
        terminalStarts.delete(workspaceId)
      } else {
        terminalStarts.set(workspaceId, remaining)
      }
    }
  },
  /** Chat admissions (`reserve`/`found`) carry the workspace they place a chat in. */
  assertMutationAdmitted(
    mutation: {
      kind: string
      command?: { kind: string; request?: { location: { workspaceId: string } } }
    },
    /** The mutation's own precondition, run once the fence admits it. */
    check?: () => void
  ): void {
    const { command } = mutation
    if (mutation.kind === 'command' && (command?.kind === 'reserve' || command?.kind === 'found')) {
      this.assertAdmitted(command.request?.location.workspaceId ?? '')
    }
    check?.()
  }
}
