import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { relocationAdmissionFence } from '../relocation-admission-fence'
import {
  blockInterruptedRelocations,
  intentSchemaProblem,
  RelocationIntentJournal,
  type RelocationIntent
} from './relocation-intent-journal'

let directory: string
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'orca-relocation-intents-'))
})
afterEach(() => {
  relocationAdmissionFence.release('repo/1')
  relocationAdmissionFence.release('repo/2')
  relocationAdmissionFence.releaseAll()
  rmSync(directory, { recursive: true, force: true })
})

const intent: RelocationIntent = {
  repoId: 'repo/1',
  args: { setupId: 's', updates: { path: '/new' } },
  oldPath: '/old',
  roots: [{ from: '/old', to: '/new' }],
  worktreeIdEntries: [['repo/1::/old', 'repo/1::/new']]
}

it('round-trips an intent, then forgets it once cleared', async () => {
  const journal = new RelocationIntentJournal(directory)
  await journal.write(intent)
  expect(await journal.readAll()).toMatchObject([{ repoId: 'repo/1', intent }])
  await journal.clear('repo/1')
  expect(await journal.readAll()).toEqual([])
})

it('blocks a repo again from its intent, and also from an intent it cannot read', async () => {
  const journal = new RelocationIntentJournal(directory)
  await journal.write(intent)
  await blockInterruptedRelocations(journal, () => {})
  expect(() => relocationAdmissionFence.assertAdmitted('repo/1::/new')).toThrow(
    /relocation_blocked:.*cut short by a restart/s
  )
  relocationAdmissionFence.release('repo/1')

  writeFileSync(join(directory, `${encodeURIComponent('repo/1')}.json`), '{ not json')
  const registered: unknown[] = []
  await blockInterruptedRelocations(journal, (repoId, read) => registered.push([repoId, read]))
  expect(registered).toEqual([['repo/1', null]])
  expect(relocationAdmissionFence.get('repo/1')?.state).toBe('blocked')
})

it('fences the whole named repo for an unreadable or malformed intent, and no other repo', async () => {
  const journal = new RelocationIntentJournal(directory)
  const file = join(directory, `${encodeURIComponent('repo/1')}.json`)
  for (const content of ['{ not json', '{"repoId":"repo/1"}']) {
    writeFileSync(file, content)
    await blockInterruptedRelocations(journal, () => {})
    for (const id of ['repo/1::/old', 'repo/1::/new']) {
      expect(() => relocationAdmissionFence.assertAdmitted(id)).toThrow(/relocation_blocked/)
    }
    expect(() => relocationAdmissionFence.assertAdmitted('repo/2::/other')).not.toThrow()
    relocationAdmissionFence.release('repo/1')
  }
  expect((await journal.readAll())[0]?.problem).toMatch(
    /^invalid schema: oldPath is not a non-empty string/
  )
})

it('fails loudly when the journal directory cannot be listed', async () => {
  const notADirectory = join(directory, 'file')
  writeFileSync(notADirectory, '')
  await expect(new RelocationIntentJournal(notADirectory).readAll()).rejects.toThrow(
    /relocation_journal_unreadable:.*ENOTDIR/
  )
})

const named = (repoId: string): string => join(directory, `${encodeURIComponent(repoId)}.json`)

it.each([
  ['args missing', { ...intent, args: undefined }, /args is not a setup update/],
  ['args without updates', { ...intent, args: { setupId: 's' } }, /args is not a setup update/],
  ['empty oldPath', { ...intent, oldPath: '' }, /oldPath/],
  [
    'ids of another repo',
    { ...intent, worktreeIdEntries: [['repo/2::/a', 'repo/1::/b']] },
    /prefixed repo\/1::/
  ],
  [
    'ids without the repo prefix',
    { ...intent, worktreeIdEntries: [['/old', '/new']] },
    /prefixed repo\/1::/
  ],
  ['empty root', { ...intent, roots: [{ from: '', to: '/n' }] }, /roots/]
])('rejects an intent with %s, on write and on read', async (_name, bad, message) => {
  expect(intentSchemaProblem(bad, 'repo/1')).toMatch(message)
  await expect(
    new RelocationIntentJournal(directory).write(Object.assign({ ...intent }, bad))
  ).rejects.toThrow(/relocation_intent_invalid/)
  expect(intentSchemaProblem(intent, 'repo/1')).toBeNull()
})

it('also fences the repo a mis-named file claims', async () => {
  writeFileSync(named('repo/1'), JSON.stringify({ ...intent, repoId: 'repo/2' }))
  await blockInterruptedRelocations(new RelocationIntentJournal(directory), () => {})
  expect(() => relocationAdmissionFence.assertAdmitted('repo/1::/x')).toThrow(/relocation_blocked/)
  expect(() => relocationAdmissionFence.assertAdmitted('repo/2::/x')).toThrow(/relocation_blocked/)
  expect(() => relocationAdmissionFence.assertAdmitted('repo/3::/x')).not.toThrow()
})

it('names the file and the recovery in the cause of an unreadable intent', async () => {
  writeFileSync(named('repo/1'), '{ nope')
  await blockInterruptedRelocations(new RelocationIntentJournal(directory), () => {})
  expect(relocationAdmissionFence.get('repo/1')?.cause).toContain(named('repo/1'))
  expect(relocationAdmissionFence.get('repo/1')?.cause).toMatch(
    /drop it at .*restore.*never deleted/s
  )
})

it('restores a validated intent, preserving the broken file with its hash and deleting nothing', async () => {
  const journal = new RelocationIntentJournal(directory)
  writeFileSync(named('repo/1'), '{ nope')
  const supplied = join(directory, 'supplied.txt')
  writeFileSync(supplied, JSON.stringify(intent))

  expect(await journal.restore('repo/1', supplied)).toEqual(intent)
  expect(await journal.readAll()).toEqual([{ repoId: 'repo/1', file: named('repo/1'), intent }])
  const kept = readdirSync(join(directory, 'quarantine'))
  const rejected = kept.find((name) => name.endsWith('.rejected'))!
  expect(readFileSync(join(directory, 'quarantine', rejected), 'utf8')).toBe('{ nope')
  expect(kept.find((name) => name.endsWith('.sha256'))).toBeDefined()
})

it('refuses a supplied file that does not validate and leaves the broken file where it was', async () => {
  const journal = new RelocationIntentJournal(directory)
  writeFileSync(named('repo/1'), '{ nope')
  const supplied = join(directory, 'supplied.txt')
  writeFileSync(supplied, JSON.stringify({ ...intent, repoId: 'repo/2' }))

  await expect(journal.restore('repo/1', supplied)).rejects.toThrow(/relocation_restore_refused/)
  expect(readFileSync(named('repo/1'), 'utf8')).toBe('{ nope')
  expect(existsSync(join(directory, 'quarantine'))).toBe(false)
})

it('closes admission for every repo, and lifts it on a rescan, when the directory cannot be listed', async () => {
  const notADirectory = join(directory, 'file')
  writeFileSync(notADirectory, '')
  const journal = new RelocationIntentJournal(notADirectory)
  await blockInterruptedRelocations(journal, () => {})
  expect(() => relocationAdmissionFence.assertAdmitted('repo/9::/any')).toThrow(
    /relocation_blocked:.*ENOTDIR/s
  )
  expect(() => relocationAdmissionFence.acquire('repo/9', [])).toThrow(/relocation_blocked/)

  rmSync(notADirectory)
  await blockInterruptedRelocations(journal, () => {})
  expect(() => relocationAdmissionFence.assertAdmitted('repo/9::/any')).not.toThrow()
})

it.skipIf(process.getuid?.() === 0)('reports EACCES of the directory with its code', async () => {
  const locked = join(directory, 'locked')
  mkdirSync(locked)
  chmodSync(locked, 0o000)
  try {
    await expect(new RelocationIntentJournal(locked).readAll()).rejects.toThrow(/EACCES/)
    await blockInterruptedRelocations(new RelocationIntentJournal(locked), () => {})
    expect(() => relocationAdmissionFence.assertAdmitted('repo/9::/any')).toThrow(/EACCES/)
  } finally {
    chmodSync(locked, 0o700)
  }
})

it('keeps the broken file active, blocking after a reopen, when publishing the restore fails', async () => {
  const journal = new RelocationIntentJournal(directory)
  writeFileSync(named('repo/1'), '{ nope')
  const supplied = join(directory, 'supplied.txt')
  writeFileSync(supplied, JSON.stringify(intent))
  const failing = vi
    .spyOn(RelocationIntentJournal.prototype, 'write')
    .mockRejectedValueOnce(Object.assign(new Error('input/output error'), { code: 'EIO' }))

  await expect(journal.restore('repo/1', supplied)).rejects.toThrow(/EIO|input\/output/)
  failing.mockRestore()

  expect(readFileSync(named('repo/1'), 'utf8')).toBe('{ nope')
  const kept = readdirSync(join(directory, 'quarantine'))
  expect(kept.some((name) => name.endsWith('.rejected'))).toBe(true)
  // A restarted runtime reads the same directory and still refuses both ids.
  await blockInterruptedRelocations(new RelocationIntentJournal(directory), () => {})
  for (const id of ['repo/1::/old', 'repo/1::/new']) {
    expect(() => relocationAdmissionFence.assertAdmitted(id)).toThrow(/relocation_blocked/)
  }
})
