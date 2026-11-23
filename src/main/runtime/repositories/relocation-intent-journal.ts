import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync
} from 'node:fs'
import { createHash } from 'node:crypto'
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
  /** The journal file that was read, so a diagnosis can name it. */
  file?: string
  /** Other repos the file claims, fenced too: its name and its content disagree about the owner. */
  relatedRepoIds?: string[]
}

/** The journal directory cannot be listed, so no repo can be named: admission stays closed as a whole. */
export class RelocationJournalUnlistableError extends Error {
  constructor(
    readonly directory: string,
    cause: unknown
  ) {
    super(`relocation_journal_unreadable: cannot list ${directory}: ${describeFailure(cause)}`, {
      cause
    })
  }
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
    // Refuse before any store changes a file that would read back as invalid.
    const problem = intentSchemaProblem(intent, intent.repoId)
    if (problem) {
      throw new Error(`relocation_intent_invalid: ${problem}`)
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

  /** The prepared move as the intent a restart needs to revert it. */
  writeMove(
    args: unknown,
    move: {
      repoId: string
      oldPath: string
      roots: { from: string; to: string }[]
      worktreeIdMap: Map<string, string>
      chatSessionIds?: string[]
    }
  ): void {
    const { repoId, oldPath, roots, chatSessionIds } = move
    this.write({
      repoId,
      args,
      oldPath,
      roots,
      worktreeIdEntries: [...move.worktreeIdMap],
      chatSessionIds
    })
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
      throw new RelocationJournalUnlistableError(this.directory, error)
    }
    return names.map((name) => {
      const repoId = safeDecode(name.slice(0, -'.json'.length))
      const file = join(this.directory!, name)
      try {
        const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
        const problem = intentSchemaProblem(parsed, repoId)
        if (!problem) {
          return { repoId, file, intent: parsed as RelocationIntent }
        }
        const claimed = (parsed as { repoId?: unknown } | null)?.repoId
        return {
          repoId,
          file,
          intent: null,
          problem: `invalid schema: ${problem}`,
          relatedRepoIds:
            typeof claimed === 'string' && claimed && claimed !== repoId ? [claimed] : []
        }
      } catch (error) {
        return { repoId, file, intent: null, problem: `unreadable: ${describeFailure(error)}` }
      }
    })
  }

  /** Where an operator drops a validated copy of a repo's intent for the next recovery request. */
  inboxFile(repoId: string): string | null {
    return this.directory ? join(this.directory, 'restore', fileFor(repoId)) : null
  }

  /**
   * Copies the active file to quarantine with the hash of its bytes, leaving the active file where
   * it is: the block must survive a failure between this copy and the publication of its successor.
   */
  preserve(repoId: string): string | null {
    if (!this.directory) {
      return null
    }
    const source = join(this.directory, fileFor(repoId))
    let bytes: Buffer
    try {
      bytes = readFileSync(source)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return null
      }
      throw error
    }
    const folder = join(this.directory, 'quarantine')
    mkdirSync(folder, { recursive: true })
    const destination = join(folder, `${fileFor(repoId)}.${Date.now()}.rejected`)
    writeDurably(destination, bytes)
    writeDurably(
      `${destination}.sha256`,
      `${createHash('sha256').update(bytes).digest('hex')}  ${source}\n`
    )
    return destination
  }

  /**
   * Installs an operator-supplied intent for a repo whose own file cannot be trusted. The supplied
   * file must pass the same strict validation and name this repo; the broken file is preserved, and
   * the validated intent replaces it by one atomic rename. A failure at any point leaves the active
   * file as it was.
   */
  restore(repoId: string, suppliedFile: string): RelocationIntent {
    const parsed: unknown = JSON.parse(readFileSync(suppliedFile, 'utf8'))
    const problem = intentSchemaProblem(parsed, repoId)
    if (problem) {
      throw new Error(`relocation_restore_refused: ${suppliedFile} is invalid: ${problem}`)
    }
    const intent = parsed as RelocationIntent
    this.preserve(repoId)
    this.write(intent)
    return intent
  }

  /** The supplied copy is kept (moved, not deleted) once it has been installed. */
  retireInbox(repoId: string): void {
    const inbox = this.inboxFile(repoId)
    if (inbox && this.directory) {
      mkdirSync(join(this.directory, 'quarantine'), { recursive: true })
      renameSync(
        inbox,
        join(this.directory, 'quarantine', `${fileFor(repoId)}.${Date.now()}.supplied`)
      )
    }
  }
}

function writeDurably(path: string, data: string | Buffer): void {
  const fd = openSync(path, 'wx')
  try {
    writeFileSync(fd, data)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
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

const isText = (value: unknown): value is string => typeof value === 'string' && value !== ''

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The one definition of a usable intent: what is written must pass it, and so must what is read. */
export function intentSchemaProblem(value: unknown, repoId: string): string | null {
  if (!isPlainObject(value)) {
    return 'not an object'
  }
  if (value.repoId !== repoId || !isText(repoId)) {
    return `repoId ${JSON.stringify(value.repoId)} differs from its file name ${JSON.stringify(repoId)}`
  }
  if (!isText(value.oldPath)) {
    return 'oldPath is not a non-empty string'
  }
  const args = value.args
  if (!isPlainObject(args) || !isText(args.setupId) || !isPlainObject(args.updates)) {
    return 'args is not a setup update with a setupId and updates'
  }
  if (args.hostId !== undefined && !isText(args.hostId)) {
    return 'args.hostId is not a non-empty string'
  }
  if (!Array.isArray(value.roots) || !value.roots.every(isRoot)) {
    return 'roots is not a list of {from, to} non-empty strings'
  }
  const ownId = (id: unknown): boolean => isText(id) && id.startsWith(`${repoId}::`)
  if (
    !Array.isArray(value.worktreeIdEntries) ||
    !value.worktreeIdEntries.every(
      (entry) => Array.isArray(entry) && entry.length === 2 && entry.every(ownId)
    )
  ) {
    return `worktreeIdEntries is not a list of [oldId, newId] pairs of ids prefixed ${repoId}::`
  }
  if (
    value.chatSessionIds !== undefined &&
    (!Array.isArray(value.chatSessionIds) || !value.chatSessionIds.every(isText))
  ) {
    return 'chatSessionIds is not a list of non-empty strings'
  }
  return null
}

const isRoot = (root: unknown): boolean =>
  isPlainObject(root) && isText(root.from) && isText(root.to)

/** Beside the profile state; null before the data path exists (nothing to persist next to). */
export function defaultRelocationIntentDirectory(): string | null {
  try {
    return join(dirname(getDataFile()), 'relocation-intents')
  } catch {
    return null
  }
}

/**
 * Turns every leftover intent back into a blocked fence, naming the interrupted move. A journal that
 * cannot be listed closes admission for every repo instead (the runtime still starts, and says why);
 * running this again after the cause is fixed lifts that and fences by repo.
 */
export function blockInterruptedRelocations(
  journal: RelocationIntentJournal,
  register: (repoId: string, intent: RelocationIntent | null) => void
): void {
  relocationAdmissionFence.releaseAll()
  let reads: RelocationIntentRead[]
  try {
    reads = journal.readAll()
  } catch (error) {
    if (error instanceof RelocationJournalUnlistableError) {
      relocationAdmissionFence.blockAll(
        `${error.message}. Admissions stay closed for every repo until the directory is readable; fix it, then restart the runtime.`
      )
      return
    }
    throw error
  }
  for (const { repoId, intent, problem, file, relatedRepoIds } of reads) {
    const ids = (intent?.worktreeIdEntries ?? []).flat()
    const how = problem
      ? ` Its journal file ${file ?? ''} is ${problem}. With a validated copy of the intent, drop it at ${journal.inboxFile(repoId)} and request the old path (docs/relocation-intent-recovery.md); the broken file is preserved in quarantine, never deleted.`
      : ''
    for (const fenced of [repoId, ...(relatedRepoIds ?? [])]) {
      if (!relocationAdmissionFence.get(fenced)) {
        relocationAdmissionFence.acquire(fenced, fenced === repoId ? ids : [])
      }
      relocationAdmissionFence.block(
        fenced,
        `A relocation of repo ${fenced} from ${intent?.oldPath ?? 'an unknown path'} was cut short by a restart; profile, Run links and chats may hold different workspace ids, so admissions stay blocked.${how}`
      )
    }
    register(repoId, intent)
  }
}
