# Recovering a repo whose relocation intent cannot be read

A repo move writes one fsynced file per repo to `<profile data dir>/relocation-intents/<encoded repo id>.json` before any store changes. After a restart, every leftover file blocks admission (chats, workers) for its repo.

## Readable intent
Request the old path (`orca project setup-update --setup <id> --path <old path>`). The persisted ids are reverted and the block is released.

## Unreadable or invalid intent
The block stays; the cause names the file and what is wrong with it (`unreadable: …` or `invalid schema: <field>`). A forward move or an old-path request is refused with that cause. Nothing is guessed or deleted.

1. Find a copy of the intent that was valid (a backup of the profile, or the file as written before the damage). It must name this repo, have `args.setupId` and `args.updates`, a non-empty `oldPath`, `roots` of `{from, to}`, and `worktreeIdEntries` whose ids all start with `<repo id>::`.
2. Call `RuntimeProjectHostSetupController.restoreRelocationIntent(repoId, copyPath)`. The copy is validated first; if it fails, nothing changes. If it passes, the broken file moves to `relocation-intents/quarantine/<name>.<epoch>.rejected` with a `.sha256` of its bytes beside it, and the validated intent is written.
3. Request the old path as above.

With no valid copy, the repo stays blocked: authority over which ids and chats moved cannot be reconstructed from the stores.

## Unlistable directory (EACCES, ENOTDIR)
The runtime starts, but admission is closed for every repo (no repo can be named) and the cause carries the path and errno code. Fix the permissions, then restart or call `rescanRelocationIntents()`.
