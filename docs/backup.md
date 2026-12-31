# Backup

`GET /backup` (Settings → Backup → Download, or `pt backup [file]`) gives everything an install knows as one file: gzipped JSON lines. Code: `src/backup/export.ts`.

## What is in it

- Every table of the agent's database: chats, memory, agents, sessions, usage, activity, skills.
- Settings and other kept values: reminders, jobs and their reports, projects, drafts, Git settings, connectors, integrations' settings, standing approvals.
- The cloud workspace's files (everything below `/home/pi`), as they are now. Not their earlier versions.

## What is not

- Keys, tokens and sign-ins of any kind: machines' credentials, CLI logins, connectors' and integrations' credentials, sandbox providers' keys, webhook secrets, push subscriptions. After a restore, machines are paired and sign-ins made again.
- Shared files, generated images and hosted apps (R2). Links to them in old chats lead nowhere on another install.
- Screenshots a tool took, and scripts' kept results.
- State that belongs to this deployment: which machine is online, what is running, the sandbox's disk, caches and day counters.

Tables are found by reading the database, so a new table is in the next backup by itself. Keys are the other way round: only those `kept` names are written, so a new secret stays out until someone adds its key on purpose. A new setting kept under a new key must be added there.

## The file

One JSON object per line:

| Line | Meaning |
|---|---|
| `{ backup, at, app, zone }` | First line. `backup` is the format's number (1). |
| `{ table, sql, indexes }` | A table and how it was made. Its rows follow. |
| `{ row }` | One row. A BLOB is `{ "$bytes": "<base64>" }`. |
| `{ key, value }` | One kept value. |
| `{ file, kind, size, mtimeMs, mode, target? }` | A file, folder or link of the workspace. A file's content follows. |
| `{ bytes }` | A piece of the file's content, base64. |
| `{ end, tables, rows, keys, files }` | Last line. A file without it was cut short. |

It is read while the install runs, so a message written during the download may or may not be in it.

## Restore

Not built yet. It will be a `pt` command for a fresh install.
