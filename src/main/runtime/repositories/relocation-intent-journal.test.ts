import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { relocationAdmissionFence } from '../relocation-admission-fence'
import { blockInterruptedRelocations, RelocationIntentJournal } from './relocation-intent-journal'

let directory: string
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'orca-relocation-intents-'))
})
afterEach(() => {
  relocationAdmissionFence.release('repo/1')
  rmSync(directory, { recursive: true, force: true })
})

const intent = {
  repoId: 'repo/1',
  args: { setupId: 's' },
  oldPath: '/old',
  roots: [{ from: '/old', to: '/new' }],
  worktreeIdEntries: [['repo/1::/old', 'repo/1::/new']] as [string, string][]
}

it('round-trips an intent, then forgets it once cleared', () => {
  const journal = new RelocationIntentJournal(directory)
  journal.write(intent)
  expect(journal.readAll()).toEqual([{ repoId: 'repo/1', intent }])
  journal.clear('repo/1')
  expect(journal.readAll()).toEqual([])
})

it('blocks a repo again from its intent, and also from an intent it cannot read', () => {
  const journal = new RelocationIntentJournal(directory)
  journal.write(intent)
  blockInterruptedRelocations(journal, () => {})
  expect(() => relocationAdmissionFence.assertAdmitted('repo/1::/new')).toThrow(
    /relocation_blocked:.*cut short by a restart/s
  )
  relocationAdmissionFence.release('repo/1')

  writeFileSync(join(directory, `${encodeURIComponent('repo/1')}.json`), '{ not json')
  const registered: unknown[] = []
  blockInterruptedRelocations(journal, (repoId, read) => registered.push([repoId, read]))
  expect(registered).toEqual([['repo/1', null]])
  expect(relocationAdmissionFence.get('repo/1')?.state).toBe('blocked')
})

it('fences the whole named repo for an unreadable or malformed intent, and no other repo', () => {
  const journal = new RelocationIntentJournal(directory)
  const file = join(directory, `${encodeURIComponent('repo/1')}.json`)
  for (const content of ['{ not json', '{"repoId":"repo/1"}']) {
    writeFileSync(file, content)
    blockInterruptedRelocations(journal, () => {})
    for (const id of ['repo/1::/old', 'repo/1::/new']) {
      expect(() => relocationAdmissionFence.assertAdmitted(id)).toThrow(/relocation_blocked/)
    }
    expect(() => relocationAdmissionFence.assertAdmitted('repo/2::/other')).not.toThrow()
    relocationAdmissionFence.release('repo/1')
  }
  expect(journal.readAll()[0]?.problem).toMatch(/^invalid schema: oldPath is not a string/)
})

it('fails loudly when the journal directory cannot be listed', () => {
  const notADirectory = join(directory, 'file')
  writeFileSync(notADirectory, '')
  expect(() => new RelocationIntentJournal(notADirectory).readAll()).toThrow(
    /relocation_journal_unreadable:.*ENOTDIR/
  )
})
