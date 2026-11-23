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

/** `problem` says why a file named a repo but yielded no usable intent. */
export type RelocationIntentRead = {
  repoId: string
  intent: RelocationIntent | null
  problem?: string
}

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

  /**
   * An unreadable or malformed file still names its repo, so it blocks that repo instead of being
   * skipped. A directory that cannot be listed names no repo at all, so it throws: admitting
   * everything because the journal is unreachable would be the silent failure this file exists for.
   */
  readAll(): RelocationIntentRead[] {
    if (!this.directory) {
      return []
    }
    let names: string[]
    try {
      names = readdirSync(this.directory).filter((name) => name.endsWith('.json'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return []
      }
      throw new Error(
        `relocation_journal_unreadable: cannot list ${this.directory}: ${describeFailure(error)}`,
        { cause: error }
      )
    }
    return names.map((name) => {
      const stem = name.slice(0, -'.json'.length)
      const repoId = safeDecode(stem)
      try {
        const parsed: unknown = JSON.parse(readFileSync(join(this.directory!, name), 'utf8'))
        const problem = intentSchemaProblem(parsed, repoId)
        return problem
          ? { repoId, intent: null, problem: `invalid schema: ${problem}` }
          : { repoId, intent: parsed as RelocationIntent }
      } catch (error) {
        return { repoId, intent: null, problem: `unreadable: ${describeFailure(error)}` }
      }
    })
  }
}

const describeFailure = (error: unknown): string => {
  const code = (error as NodeJS.ErrnoException).code
  return `${code ? `${code} ` : ''}${error instanceof Error ? error.message : String(error)}`
}

const safeDecode = (stem: string): string => {
  try {
    return decodeURIComponent(stem)
  } catch {
    return stem
  }
}

const isStringPair = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.length === 2 &&
  typeof value[0] === 'string' &&
  typeof value[1] === 'string'

function intentSchemaProblem(value: unknown, repoId: string): string | null {
  if (typeof value !== 'object' || value === null) {
    return 'not an object'
  }
  const intent = value as Record<string, unknown>
  if (intent.repoId !== repoId) {
    return `repoId ${JSON.stringify(intent.repoId)} differs from its file name ${JSON.stringify(repoId)}`
  }
  if (typeof intent.oldPath !== 'string') {
    return 'oldPath is not a string'
  }
  if (
    !Array.isArray(intent.roots) ||
    !intent.roots.every(
      (root) =>
        typeof root === 'object' &&
        root !== null &&
        typeof (root as { from?: unknown }).from === 'string' &&
        typeof (root as { to?: unknown }).to === 'string'
    )
  ) {
    return 'roots is not a list of {from, to} strings'
  }
  if (!Array.isArray(intent.worktreeIdEntries) || !intent.worktreeIdEntries.every(isStringPair)) {
    return 'worktreeIdEntries is not a list of [oldId, newId] string pairs'
  }
  if (
    intent.chatSessionIds !== undefined &&
    (!Array.isArray(intent.chatSessionIds) ||
      !intent.chatSessionIds.every((id) => typeof id === 'string'))
  ) {
    return 'chatSessionIds is not a list of strings'
  }
  return null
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
  for (const { repoId, intent, problem } of journal.readAll()) {
    const ids = (intent?.worktreeIdEntries ?? []).flat()
    if (!relocationAdmissionFence.get(repoId)) {
      relocationAdmissionFence.acquire(repoId, ids)
    }
    relocationAdmissionFence.block(
      repoId,
      `A relocation of repo ${repoId} from ${intent?.oldPath ?? 'an unknown path'} was cut short by a restart${problem ? ` (its journal file is ${problem})` : ''}; profile, Run links and chats may hold different workspace ids, so admissions stay blocked.`
    )
    register(repoId, intent)
  }
}
