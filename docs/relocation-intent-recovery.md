# Recovering an interrupted repo relocation

`orca project setup-update --setup <id> --path <new path>` moves a registered checkout. Before any store changes, it writes one fsynced file per repo to `<profile data dir>/relocation-intents/<encoded repo id>.json` and removes it once the move committed or fully reverted. A leftover file after a restart, or a move that could not be reverted, blocks admission (chats, workers) for that repo.

## Readable intent

Request the old path (`orca project setup-update --setup <id> --path <old path>`). The recorded ids are reverted and the block is released.

## Unreadable or invalid intent

The block stays, and its cause names the file and what is wrong with it (`unreadable: …` or `invalid schema: <field>`). A forward move or an old-path request is refused with that cause. Nothing is guessed or deleted.

1. Find a copy of the intent that was valid (a backup of the profile, or the file as written before the damage). It must name this repo and have `args.setupId`, `args.updates`, a non-empty `oldPath`, `roots` of `{from, to}`, and `worktreeIdEntries` whose ids all start with `<repo id>::`.
2. Copy it to `relocation-intents/restore/<encoded repo id>.json` (the cause prints the exact path). Write access to the profile directory is the authorization.
3. Request the old path as above. The runtime validates the copy first; if it fails, nothing changes and the request is refused with the reason. If it passes, the broken file is copied to `relocation-intents/quarantine/` as `*.rejected` with its `.sha256`, the validated intent replaces the active file by one atomic rename (so a crash in between leaves the repo blocked), the supplied copy moves to `quarantine/` as `*.supplied`, and the revert runs.

With no valid copy, the repo stays blocked: which ids and chats moved cannot be reconstructed from the stores.

## Unlistable directory (EACCES, ENOTDIR)

The runtime starts, but admission is closed for every repo, and the cause carries the path and errno code. Fix the permissions, then restart the runtime.
