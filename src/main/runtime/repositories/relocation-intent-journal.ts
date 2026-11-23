import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { getDataFile } from '../../persistence/loading-store/user-data-path'
import { relocationAdmissionFence } from '../relocation-admission-fence'

/** What a restarted runtime needs to block admission and revert a relocation that was cut short. */
export type RelocationIntent = {
  repoId: string
  /** The prepared setup-update args, replayed with the old path to revert the profile. */
  args: unknown
  oldPath: string
  roots: { from: string; to: string }[]
  worktreeIdEntries: [string, string][]
  chatSessionIds?: string[]
}

export type RelocationIntentRead = { repoId: string; intent: RelocationIntent | null }

const fileFor = (repoId: string): string => `${encodeURIComponent(repoId)}.json`

/**
 * One file per repo, written and fsynced before the first store changes and removed once the move
 * committed or fully reverted. It outlives the process, so a crash between two stores leaves a
 * trace that the next start turns back into a blocked fence.
 */
export class RelocationIntentJournal {
  constructor(private readonly directory: string | null) {}

  write(intent: RelocationIntent): void {
    if (!this.directory) {
      return
    }
    mkdirSync(this.directory, { recursive: true })
    const target = join(this.directory, fileFor(intent.repoId))
    const temporary = `${target}.${process.pid}.tmp`
    const fd = openSync(temporary, 'w')
    try {
      writeSync(fd, JSON.stringify(intent))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(temporary, target)
  }

  clear(repoId: string): void {
    if (this.directory) {
      rmSync(join(this.directory, fileFor(repoId)), { force: true })
    }
  }

  /** An unreadable file still names its repo, so it blocks that repo instead of being skipped. */
  readAll(): RelocationIntentRead[] {
    if (!this.directory) {
      return []
    }
    let names: string[]
    try {
      names = readdirSync(this.directory).filter((name) => name.endsWith('.json'))
    } catch {
      return []
    }
    return names.map((name) => {
      const repoId = decodeURIComponent(name.slice(0, -'.json'.length))
      try {
        return {
          repoId,
          intent: JSON.parse(readFileSync(join(this.directory!, name), 'utf8')) as RelocationIntent
        }
      } catch {
        return { repoId, intent: null }
      }
    })
  }
}

/** Beside the profile state; null before the data path exists (nothing to persist next to). */
export function defaultRelocationIntentDirectory(): string | null {
  try {
    return join(dirname(getDataFile()), 'relocation-intents')
  } catch {
    return null
  }
}

/** Turns every leftover intent back into a blocked fence, naming the interrupted move. */
export function blockInterruptedRelocations(
  journal: RelocationIntentJournal,
  register: (repoId: string, intent: RelocationIntent | null) => void
): void {
  for (const { repoId, intent } of journal.readAll()) {
    const ids = (intent?.worktreeIdEntries ?? []).flat()
    if (!relocationAdmissionFence.get(repoId)) {
      relocationAdmissionFence.acquire(repoId, ids)
    }
    relocationAdmissionFence.block(
      repoId,
      `A relocation of repo ${repoId} from ${intent?.oldPath ?? 'an unknown path'} was cut short by a restart; profile, Run links and chats may hold different workspace ids, so admissions stay blocked.`
    )
    register(repoId, intent)
  }
}
