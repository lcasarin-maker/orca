import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { encodeClaudeProjectPath } from '../../../ai-vault/scanners/claude/claude-project-dir-encoding'
import { findClaudeSessionFile } from '../../../native-chat/transcript-discovery/session-file-resolver-claude-probe'
import { claudeLaunchResumesTranscript } from './claude-structured-launch-home'

const SESSION = '5b0b7f0e-8a53-4a4e-9a52-0a1f6d9d7c11'
const OLD_CWD = '/work/old-name'
const NEW_CWD = '/work/new-name'

/**
 * After a repo moves, its Claude transcripts still sit in the bucket encoded from the old cwd. This
 * pins what Orca can and cannot do about that, on an isolated Claude config home. Whether the
 * Claude Code binary then resumes from the new cwd is its own lookup, which only a real binary can
 * answer; the comment on `claudeLaunchResumesTranscript` says it keeps transcripts per cwd bucket.
 */
describe('a Claude transcript after its repo moved', () => {
  let configDir: string
  let projects: string
  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), 'orca-claude-home-'))
    projects = join(configDir, 'projects')
    mkdirSync(join(projects, encodeClaudeProjectPath(OLD_CWD)), { recursive: true })
    writeFileSync(join(projects, encodeClaudeProjectPath(OLD_CWD), `${SESSION}.jsonl`), '{}\n')
  })
  afterEach(() => rmSync(configDir, { recursive: true, force: true }))

  it("Orca's reader still finds it from the new cwd, in the old bucket", async () => {
    const found = await findClaudeSessionFile(projects, SESSION, { cwd: NEW_CWD })
    expect(found).toBe(join(projects, '-work-old-name', `${SESSION}.jsonl`))
    // The new cwd's own bucket does not hold it.
    expect(encodeClaudeProjectPath(NEW_CWD)).toBe('-work-new-name')
    expect(
      await findClaudeSessionFile(projects, 'a-session-with-no-transcript', { cwd: NEW_CWD })
    ).toBeNull()
  })

  it('a chat with a stored leaf still launches as a resume at the new cwd, whatever bucket holds it', async () => {
    const resumes = (leafUuid: string | null) =>
      claudeLaunchResumesTranscript({
        router: undefined,
        leafUuid,
        providerSessionId: SESSION,
        claudeConfigDir: configDir,
        recordHome: configDir,
        cwd: NEW_CWD
      })
    expect(await resumes('leaf-1')).toBe(true)
    // With no stored leaf the decision follows the transcript that Orca finds (it finds the old bucket).
    expect(await resumes(null)).toBe(true)
  })
})
