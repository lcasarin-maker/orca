# Recovering a repo whose relocation intent cannot be read

A repo move writes one fsynced file per repo to `<profile data dir>/relocation-intents/<encoded repo id>.json` before any store changes. After a restart, every leftover file blocks admission (chats, workers) for its repo.

## Readable intent
Request the old path (`orca project setup-update --setup <id> --path <old path>`). The persisted ids are reverted and the block is released.

## Unreadable or invalid intent
The block stays; the cause names the file and what is wrong with it (`unreadable: …` or `invalid schema: <field>`). A forward move or an old-path request is refused with that cause. Nothing is guessed or deleted.

1. Find a copy of the intent that was valid (a backup of the profile, or the file as written before the damage). It must name this repo, have `args.setupId` and `args.updates`, a non-empty `oldPath`, `roots` of `{from, to}`, and `worktreeIdEntries` whose ids all start with `<repo id>::`.
2. Copy it to `relocation-intents/restore/<encoded repo id>.json` (the cause prints the exact path). The profile directory's permissions are the authentication; no new RPC exists.
3. Request the old path as above, through the existing authenticated entry (`orca project setup-update --setup <id> --path <old path>`). The runtime validates the copy first; if it fails, nothing changes and the request is refused with the reason. If it passes, the broken file is copied to `relocation-intents/quarantine/<name>.<epoch>.rejected` with its `.sha256`, the validated intent replaces the active file by one atomic rename (the active file is never absent, so a crash or EIO in between leaves the repo blocked), the supplied copy moves to `quarantine/…supplied`, and the revert runs.

With no valid copy, the repo stays blocked: authority over which ids and chats moved cannot be reconstructed from the stores.

## Unlistable directory (EACCES, ENOTDIR)
The runtime starts, but admission is closed for every repo (no repo can be named) and the cause carries the path and errno code. Fix the permissions, then restart or call `rescanRelocationIntents()`.
