# Backup

`GET /backup` (Settings → Backup → Download, or `pt backup [file]`) gives everything an install knows as one file: gzipped JSON lines. Code: `src/backup/export.ts`.

## What is in it

- Every table of the agent's database: chats, memory, agents, sessions, usage, activity, skills.
- Settings and other kept values: reminders, jobs and their reports, projects, drafts, Git settings, connectors, integrations' settings, standing approvals.
- The cloud workspace's files (everything below `/home/pi`), as they are now. Not their earlier versions.

## What is not

- Keys, tokens and sign-ins that PiTerm stores: machines' credentials, CLI logins, connectors' and integrations' credentials, sandbox providers' keys, model providers' API keys set in Settings, webhook secrets, push subscriptions. After a restore, machines are paired and sign-ins made again.
- Shared files, generated images and hosted apps (R2). Links to them in old chats lead nowhere on another install.
- Screenshots a tool took, and scripts' kept results.
- A connector's address is kept without its query (`?apiKey=…`), where a key may be. Enter it again after a restore.
- State that belongs to this deployment: which machine is online, what is running, the sandbox's disk, caches and day counters.

Two things PiTerm can't tell from a secret are in it as they are: the workspace's files (a `.env` or key file you or an agent saved there is copied like any other file), and what you typed yourself, such as a web address in a job or a message that holds a key. Keep the file as you would keep those.

Tables are found by reading the database, so a new table is in the next backup by itself. Keys are the other way round: only those `kept` names are written, so a new secret stays out until someone adds its key on purpose. A new setting kept under a new key must be added there.

## The file

One JSON object per line:

| Line | Meaning |
|---|---|
| `{ backup, at, app, zone, snapshot }` | First line. `backup` is the format's number (1). `zone` is the time zone the install worked in: a restore keeps it as the install's time zone when the backup has no `time-zone` key (none was set in Settings), so scheduled times don't move. `snapshot`: whether the database is one moment (see below); absent in a backup made before this was said. |
| `{ table, sql, indexes }` | A table and how it was made. Its rows follow. |
| `{ row }` | One row. A BLOB is `{ "$bytes": "<base64>" }`. |
| `{ key, value }` | One kept value. |
| `{ file, kind, size, mtimeMs, mode, target? }` | A file, folder or link of the workspace. A file's content follows. |
| `{ bytes }` | A piece of the file's content, base64. |
| `{ skipped, why }` | A workspace file that was deleted, or couldn't be read, while the backup was made. |
| `{ end, tables, rows, keys, files, skipped }` | Last line of a whole backup. |
| `{ error }` | Last line of one that failed part way. |

A backup is whole only if its last line is the `end` line. The connection closes the same way when one fails part way, so the app and `pt backup` both check that line before they keep the file; `pt` writes to `<file>.part` until then. With another client, check it yourself.

A backup's first line says `snapshot`. When it is `true`, the database and the kept values are the install at one moment, the one the download began at: what is written during the download is not in it, and no chat is caught with half of its last step. The transcript, its ids and the search text only grow, so they are read where they are, up to where they stood at that moment; every other table and the kept values are copied inside the database first and read from the copies, which go when the download ends, is given up, or isn't read from for ten minutes.

A copy stalls the install while it is made and is billed as writes, so it is only made up to 20,000 rows or 100 MB (`COPY_ROWS_AT_MOST`, `COPY_BYTES_AT_MOST`): a snapshot backup writes at most that many rows, of the 100,000 a day Cloudflare's free plan allows. Past that, or when the copy can't be made (the day's writes or the storage are used up), the backup says `snapshot: false` and is read as the install runs: a message written during the download may or may not be in it, and restore puts the transcript's counters right. Take such a backup while nothing is running if it matters.

The workspace's files are never part of that moment: each is read when the download reaches it, whole and as it is then, so a file can be newer than the chat beside it.

One backup is downloaded at a time: a second `GET /backup` meanwhile is answered 409.

It reads only as fast as the download takes it, so a slow connection doesn't fill the server's memory. A page of another site can't start one.

## Restore

`pt restore <file>` puts a backup into a new install. Code: `src/backup/restore.ts`, `cli/restore.ts`.

1. Deploy PiTerm afresh and sign `pt` in to it with the access token or a service token (a CLI login can't restore).
2. Run `pt restore piterm-backup-2026-12-31.jsonl.gz`.
3. Pair your machines again, and sign in again to connectors and integrations. A backup holds no keys.

It goes only into an install nobody has used: one with a chat, an agent or a model call is refused. A backup of a newer PiTerm than the install is refused too; an older one is brought up to date as any database is.

How it works: `pt` checks the file is whole, then sends its lines in numbered batches (`POST /restore?step=lines&n=…`), so the file's size doesn't matter. The server keeps them aside, in tables named `restore__…`, and changes nothing of the running install except the workspace, whose files are written as they come. A workspace file longer than a batch is held by the workspace once while it comes, what is past 8 MB of it in R2 already, so a file up to the workspace's own limit (1 GB) needs no room for a second copy. A restore begun again or cancelled gives up the file that was half way. After the last batch it checks the backup's own counts against what came, starts again, and swaps the tables in as the first thing that start does, in one transaction.

After a restore:

- Scheduled jobs and reminders that came due in the meantime run, as after any time the server was off.
- A reply the backup caught half way is finished.
- Each webhook source has a new secret and no URL. Renew its URL in Settings and give both to the sender.
- A connector's address has no query (see above): put its key back.
- Chats, agents and jobs that named a machine name one that isn't paired yet. Pair a machine under the same name, or pick another place.
- Links in old chats to shared files, generated images and hosted apps lead nowhere.
- Files keep their content, not their modes or times, and the workspace's earlier versions are not in a backup.
