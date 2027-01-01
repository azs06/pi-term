# Runner

From a checkout of this repo, which is the old way: an installed `pt` does the same ([below](#with-an-installed-pt)), but no release of it is published yet.

```bash
PI_TERM_URL=<address> ./runner/install.sh --pair   # pair this machine through the web first (prints a code to approve), then install
./runner/install.sh       # launchd agent: starts at login, restarts on crash; logs in ~/Library/Logs/pi-term-runner.log (see [Linux and WSL](runner-linux-wsl.md))
./runner/install.sh --browser     # also install the screenshot browser (the pinned build); --no-browser removes it (macOS)
./runner/uninstall.sh
npm run runner            # or run it in the foreground (exits if the launchd one is already running)
```

The runner has no default address. `install.sh` takes it from `PI_TERM_URL`, else from `runner.json` (saved when the machine was paired), else from the service it is replacing; without one it stops and says so.

The first time `install.sh` runs in a terminal, it offers a headless browser for the agent's `screenshot` tool: Google's `chrome-headless-shell` (Chrome for Testing, about 105 MB) into `~/.local/share/pi-term/browser`, a folder only the runner uses (`current` links to the version in use). It never opens a window, and it isn't your Chrome: none of your profile, logins or history is involved. Enter means no. The answer is kept in `~/.config/pi-term/screenshot-browser`, so later runs don't ask. The build is pinned in `install.sh` (`BROWSER_BUILD`), and the downloader, `@puppeteer/browsers`, comes with every package it needs from the lock file in `runner/browser-installer`, installed with `npm ci --ignore-scripts` for each download and deleted after. With yes, every run of `install.sh` installs the pinned build unless it is already there and runs, and removes other versions; nothing else updates it. A download goes to a staging folder beside the browser and replaces the version in use only once it runs, so a failed or interrupted one leaves that version as it was (and only warns: the runner is installed anyway). `--browser` turns it on (and installs the pinned build now if it is missing or doesn't run), `--no-browser` turns it off and deletes the folder, and `PI_TERM_BROWSER=yes|no` does the same as the flags. With no terminal to ask (a script, or piped input) and no answer kept, it is skipped, and asked next time. `uninstall.sh` deletes the folder and keeps the answer. Neither script installs or deletes through a symlink at or above the folder. The runner's sandbox lets commands run the browser and read its folder only while the answer is yes and the folder is a real one at its own path, never through a symlink; commands and the file methods can't write in `~/.local/share/pi-term`, whatever the grants (even `~`). The browser runs inside the same sandbox as any command, so it can open what the agent's commands could read and nothing more. The agent uses it only to take screenshots; it can't click or type with it.

The runner connects outbound only, so it needs no open ports. It sends a heartbeat every 25s. If the cloud hears nothing for 70s (typically because the Mac went to sleep), it treats the Mac as offline: in-flight tool calls fail with a clear error, and the system prompt tells the model the Mac is offline. On wake, the runner notices the dead socket and reconnects.

### With an installed `pt`

An installed `pt` brings the runner with it, and runs it as a service without this repo ([design](pt-cli/README.md)). No release is published yet; until one is, use `runner/install.sh`. **Settings → Machines → Add machine** shows the install command once there is one.

```bash
pt onboard https://pi.example.com   # pair this machine, grant its folders, start its runner
pt runtime install        # start at login, restart after a crash; again after a new PATH
pt runtime status         # is it up, connected, and which version; exit 1 if it isn't up
pt runtime logs -f        # -n <lines> for more or fewer than 100
pt runtime start | stop | restart
pt runtime uninstall      # keeps ~/.config/pi-term: pairing and grants
pt runtime run            # in the foreground
pt runtime browser install | remove            # macOS: the browser for screenshots
pt runtime sandbox [auto | system | bundled]   # Linux and WSL: bubblewrap and pasta
pt update                 # to the newest release; --check only looks, --now doesn't wait
pt update --rollback      # back to the version in use before
pt doctor                 # what is right and wrong here, and what helps
```

- **The install script** (`scripts/install.sh`, published with each release) is for macOS on Apple silicon, and Linux and WSL 2 with glibc, on x64 and arm64. It needs `curl` or `wget` (without `curl`: `wget -qO- <address>/install.sh | sh`), and runs without sudo; it refuses root. It checks the download, puts it in `~/.local/share/pi-term/versions`, and writes `~/.local/bin/pt`. It changes no dotfile: when `pt` isn't on your PATH, or another `pt` comes first, it prints the line to add. It never goes back to an older version without `--downgrade`. A runner that is up goes on with its version until `pt runtime restart`.
- **`pt doctor`** only looks: it changes, starts and asks nothing. Exit 1 means that something keeps `pt` or the runner from working; a warning or a note doesn't.
- **`pt onboard`** first looks at everything that could stop it, and asks what it needs to; only then does it show a pairing code. It asks where your code is: one folder or several, with a space between them (`~/code ~/work`), quoted if a name has one. It also makes and opens `~/pi-term-sessions`, for the copies that tasks work in. `--grant <folder>` and `--grant-read <folder>` may be repeated. `--browser` or `--no-browser` (macOS), `--sandbox-tools=auto|system|bundled` (Linux, WSL), `--no-service`, and `--yes` for where it would ask. Without an address it takes the one this machine is paired with, then, for a machine that isn't paired yet, the last login's, then `PI_TERM_URL`.
- **Run it again** after a Ctrl-C or a failure, or to add a grant: it goes on with what is missing, and pairs no second time. Another address than the one the machine is paired with is refused.
- `--re-pair` gives the machine a new credential, or moves it to another PiTerm. The old pairing works until the new one is approved, and the machine stays listed at the old PiTerm until you remove it there.
- It is no login: `pt login` is approved by itself, and a Restricted machine needs none.
- **A machine paired long ago** may have no address in `runner.json`. Its service goes on working, as an `install.sh` service names it. Where nothing does, the runner stops and says what to run: `pt onboard --no-service https://pi.example.com`. If you gave a wrong address there, correct `url` in `runner.json`.
- The browser is the build `install.sh` pins, from Google's own storage, checked against a sha256 in `cli/browser.ts` before it is unpacked. Google publishes none: it is of the file as downloaded, whose md5 was the one Google's storage gives.

- **`pt update`** takes only a release that is signed with a key this `pt` has, newer than the installed one. It tries it before use, waits up to 2 minutes for what the agent does on this machine, and has the service start again. If the new runner isn't up in 30 seconds, the old version comes back, and `pt` says why. Meanwhile the agent is told to try again in a minute. Stopped anywhere, run it again: it first ends what was begun.
  - Where no opened folder can hold the copies that tasks work in, it makes and opens `~/pi-term-sessions`. The runner does the same as it starts. Once: remove that folder, and it stays closed. An `access.jsonc` that is invalid, or can't be changed with its comments kept, is left alone.
  - A runner started with `pt runtime run` is stopped, for you to start again. One that runs from a checkout goes on; update that with git.
  - The last two versions stay, and any that a process still runs from.
  - `pt update 0.3.0` takes that version, also a pre-release, or one you rolled back.
  - If the installed `pt` can't start at all, so neither can `pt update --rollback`, go back by hand, then run `pt runtime restart` (`ls ~/.local/share/pi-term/versions` lists them): `ln -sfn versions/<previous> ~/.local/share/pi-term/current`

- The service runs `~/.local/share/pi-term/current/pt runtime run`. Its file names no repo, version or address: `runner.json` says which machine this is, and for which PiTerm.
- **Over an `install.sh` service** it goes on as the same machine. Its id, address and agent go into `runner.json` where that lacks them; its `PATH` (with your shell's folders added) and other variables stay. The old file is kept beside the new one as `.bak`. If the new runner doesn't start, the old service comes back, and `pt` says so.
- A `~/notes` from before `~/workspace` is moved, but only on a Mac whose grants still name `~/notes` and no `~/workspace`.
- It won't replace a service file that isn't its own, install over a runner you started by hand, or touch the service with a `HOME` that isn't yours.
- To start again with only your shell's `PATH`: `pt runtime uninstall`, then `install`. An `install.sh` service's id and address go into `runner.json` first. The screenshot browser, or pi-term's bubblewrap and pasta, are deleted too, and `install` downloads them again.
- To go back to a checkout: `./runner/install.sh`.

### Folder access

The agent may use only the folders listed in `~/.config/pi-term/access.jsonc` on the Mac; everything else is denied. Folders are opened on the device only: Settings shows them and can take one away, but not a read-only folder inside a read-write one, since that would open it. Edits apply to the next tool call (no restart). Edit the file, or use `pt grant`, which keeps your comments:

```bash
pt grant                          # list: what each is for, and how many projects are in it
pt grant ~/code ~/work            # read-write, one or several; --read, --note "<text>" (for one)
pt grant remove ~/code/app        # or rm
```

A folder named like a command: `pt grant ./list`. A read-write grant that holds your shell's startup files or a link to them (`~`, `/`, a dotfiles folder), or a folder on your `PATH`, leaves the sandbox no protection, so `pt` warns and asks first; without a terminal it needs `--yes`.

An opened folder gives the agent everything in it, to read and change, but for git's own files.

#### Git's own files

In your folders, the agent can't change what git runs from inside `.git`: `hooks`, `config`, `config.worktree` and `commondir` of each repo, of its submodules (`.git/modules`) and of its worktrees, and a `.git` that is a file. Else your editor, which asks git for the status, could run something of the agent's outside the sandbox. The repo's folder can't be moved or deleted by the agent either. It can commit, fetch, branch, merge, rebase, stash and push. `~/workspace` and `~/pi-term-sessions` are PiTerm's own, and not guarded.

- So git can't save settings there. `git push -u`, `git remote add`, `git submodule init` and `update`, and `git lfs install` fail; `git push origin HEAD` works. Commands in those folders get `branch.autoSetupMerge=false`, `push.default=current`, `HUSKY=0` and `SKIP_INSTALL_SIMPLE_GIT_HOOKS=1`. `npm install` works where a package installs hooks after it (husky, simple-git-hooks, lefthook, pre-commit), without them; a `prepare` script that runs `lefthook install` or `pre-commit install` itself fails the install: use `npm install --ignore-scripts`.
- **It is no wall.** What you run from the repo yourself (`npm run dev`, a Makefile, tracked `.husky/` hooks, a file your git config includes) may have been changed by the agent, as with any coding agent. So may a rebase it left unfinished: look at it before `git rebase --continue`.
- Repos are looked for 3 folders deep, without `node_modules`, and through no symlink. One the agent makes beside yours is guarded from about the next command on, as the agent left it. The file methods refuse these files at any depth.
- Your `git status` also asks repos inside yours, so the agent can't leave one there that runs something. On macOS `git init` and `git clone` inside a repo of yours fail, as does `git init` in a folder that holds some. One that gets there another way, or on Linux, is looked at when the command ends and every 2 seconds while it runs: one with settings or hooks of its own is left as it is, since it may be yours, but the runner's log and the command's output warn of it, and tasks use a copy of your repo until it is gone, cleaned up, or the runner restarts. Your git could run what it holds, so look at it first. One more than 3 folders deep is seen once your repo's index names it. On macOS, one made by a program that a command left running in the background is not noticed.
- The sandbox takes about 1000 repos on macOS and 30 on Linux, where each makes every command start later; worktrees count too (up to two repos' worth each). Those you last worked in come first. The rest, and those on a Windows drive, are not guarded: tasks use copies of them, and of all repos where more than 100 are left out. `pt grant` and the runner's log say so.
- A folder in there that can't be read (`chmod 000`) can't be changed either: it could hide a repo.
- On Linux, the runner puts an empty `hooks` folder in a repo without one , and while commands run a `commondir` that says "here" and an empty `config.worktree`: bubblewrap can hold only what is there. It can't hold a symlink, so a `.git` with its `config` or `hooks` as one is read-only whole, and a repo whose `.git` is one is too. A repo that appears while a command runs is guarded once that has ended.

```jsonc
{
  "folders": [
    { "path": "~/workspace", "access": "read-write" },
    { "path": "~/Documents/reference", "access": "read" },
    { "path": "~/code/pi-term", "access": "read-write", "note": "your own source code" }   // the note goes to the agent
  ],
  "deny": ["~/workspace/private"], // carve-outs inside granted folders
  "toolPaths": ["~/.deno"]       // extra read-only paths that commands need (toolchains), added to the defaults
}
```

To let the agent run coding-agent CLIs (pi, codex, claude) for reviews and delegated work, open their state to commands. This hands the agent those CLIs' sign-ins, so it is off by default. Add these fields to your `access.jsonc`, next to `folders`:

```jsonc
{
  "folders": [ /* your folders, as above */ ],
  "toolPaths": ["~/.local/share/claude"],                                       // claude's binary (~/.local/bin/claude links here)
  "toolWritePaths": ["~/.pi-agent", "~/.codex", "~/.claude", "~/.claude.json"], // read-write for commands, not the file tools
  "shellEnv": { "PI_CODING_AGENT_DIR": "~/.pi-agent" },                         // the agent's pi gets its own home
  "keychain": true                                                              // claude's sign-in lives in the keychain
}
```

The agent's pi cannot use `~/.pi`: the runner relays models from there, and pi's config can name commands to run, so a command that could write it would run as the runner. Sign in to the agent's pi once with `PI_CODING_AGENT_DIR=~/.pi-agent pi` and `/login`. Use a separate login rather than copying `~/.pi/agent/auth.json`, since a subscription's refresh token works only once and the two copies would sign each other out.

### Delegating to Claude Code

With that set up, the agent's `claude_code` tool hands a coding task to Claude Code on your Mac, signed in with your Claude subscription (`src/claude-code/`). Examples: fix this bug, implement that change, review this diff. It runs the unmodified CLI headless (`claude -p`) with its own prompt, tools and `CLAUDE.md`, in the folder you name, inside the same sandbox as the agent's bash. Its steps stream into the chat. The agent gets back Claude Code's report, a session id to continue it (`resume`), and `git status` of what changed, and checks the work before telling you. `mode: "read"` takes away its file-editing tools for reviews and investigations. Its commands still run, inside the sandbox.

- **Your subscription, only on your Mac** (or another of your Personal machines: [Several machines](machines.md)). It never runs in the sandbox or as a model fallback, and it isn't offered to scheduled jobs or helpers. With the Mac asleep, the tool says so. It runs only if `claude auth status` shows a claude.ai login. It unsets `ANTHROPIC_API_KEY`, and stops if Claude Code would bill an API key anyway. Your MCP connectors are left out (`--strict-mcp-config`).
- **Outward steps come back to you.** PiTerm's approvals check the agent's own commands, not Claude Code's. So a PreToolUse hook refuses the same commands the approvals would ask about: pushes, deploys, publishing, requests that change something, `gh` writes, remote shells, mail and git push settings. Claude Code lists them in its report, and the agent runs them itself, where they wait for your OK. Like the approvals, the hook reads command lines and isn't a wall: `python -c "requests.post(…)"` gets past both.
- **Limits:** 30 minutes by default (`minutes`, up to 120), 60 turns (`max_turns`). **Stop** kills it.

Delegating whole tasks to Claude Code is the supported way to use a subscription here. A subscription login powering PiTerm's own loop as a model would go against Anthropic's terms for consumer plans, so PiTerm doesn't offer that.

- File tools resolve the real path (following symlinks) and refuse anything outside the grants with `permission_denied`. The operations themselves then run in a helper process under the same sandbox as `bash` (`runner/file-helper.ts`), so a symlink swapped in after the check still cannot reach a protected file.
- `bash` runs under the macOS sandbox (`sandbox-exec`) with a profile generated from the same file (`~/.config/pi-term/sandbox/shell.sb`). Reads are denied by default: commands can read granted folders, tool paths (nvm, cargo, `~/.gitconfig`, …), the temp folders, and the system folders programs need (`/usr`, `/bin`, `/System`, `/etc`, Homebrew, the developer tools); nothing else, such as `/Library/Application Support` or `/opt`. Add others to `toolPaths`. Commands can write only in read-write grants and the temp folders, and cannot move or delete a folder that holds a `deny` path, nor a granted folder itself or one above it, in the temp folders too. AppleScript, `open`, `launchctl`, `security`, and the keychain service are blocked (`"keychain": true` unblocks `security`, the keychain service, and `~/Library/Keychains`), and credential-like environment variables are removed.
- File tools also refuse to move or delete a folder holding a protected path or granted by itself, and temp file names must be plain names.
- Read-only, even inside a read-write grant: `~/.local/share/pi-term`, `~/.local/bin/pt`, and the folders whose programs your session starts by itself, outside the sandbox (`~/Library/LaunchAgents` on macOS; `~/.config/systemd/user`, `~/.config/environment.d`, `~/.local/share/systemd/user` and `~/.config/autostart` on Linux). This does not make a read-write grant of `~` safe: it still lets commands write your shell's startup files (`~/.zshrc`, `~/.profile`), which run outside the sandbox. Grant the folders you work in instead.
- Always denied, even inside a grant as broad as `~`: `~/.config/pi-term` (including this file), `~/.pi`, `~/.ssh`, `~/.gnupg`, the keychains, wrangler/gh/gcloud/AWS/Azure/kube/docker credentials, `~/.netrc`, `~/.npmrc`, and `~/.git-credentials`. `toolWritePaths` may not name any of them; `"keychain": true` opens the keychains to commands, never to the file tools.
- A path in `access.jsonc` is found again through its symlinks at every load. If one of those links is in a place the agent may write, the temp folders among them, or could write under an earlier version of the file (`~/.config/pi-term/sandbox/reaches.json` remembers), and leads out of what it was granted, everything is denied until you name the real folder: the agent could have made the link. `pt grant` always saves the real folder.
- The default tool paths (`~/.nvm`, `~/.cargo`, `~/.gitconfig`, …) and the temp folder are looked at the same way, but one that fails is only left out, and the runner's log says so. If the link is yours, add the real folder to `toolPaths`.
- A symlink on the way to a protected path (`~/.ssh` kept in a dotfiles folder, say) can't be changed from the sandbox on macOS. On Linux bubblewrap can't hold a symlink, so a read-write grant around such a link is refused, with the reason; grant the folders beside it. An `access.jsonc` that is a symlink has the file it leads to protected as well.
- On Linux, after a change of `access.jsonc`, a command still running from before may be able to swap a folder that new commands mount. New commands and file tools then wait: they fail, saying so, until it has ended.
- A missing or malformed file denies everything, and the runner logs why. The grants also go to the agent's system prompt, so it knows what it can use.
- Videos never go into the workspace repo: they are stored in R2 under their SHA-256 (`notes-media/<sha256>`), and the repo gets a pointer, `.media/<path>.json`, so a video added, moved, or deleted on one machine follows on the others (`runner/media.ts`, `src/notes/media.ts`). Package caches and build output (`node_modules`, `.npm`, `.wrangler`, ...) and any other file over 30 MB are left out of the repo and reported to the agent. R2 keeps every video blob, so an older pointer in the history can bring one back.
- Workspace sync's git runs outside the sandbox, so it ignores your global and system git config, which the agent's commands may be able to write (a grant of `~`, or a tool path); it keeps only `core.excludesFile`. For the same reason it never runs git inside a git repository within the workspace (a clone, say), whose config the agent could write. A folder that is a repository before any of its files were synced goes into the repo as a single entry (a gitlink), not its files, and that entry stays at the commit it was first recorded at; a folder whose files were already synced when it became a repository keeps syncing them.
- The folder's sync with the cloud workspace ([workspace-sync.md](workspace-sync.md)) is experimental and off. `PI_TERM_WORKSPACE_SYNC=on` with `PI_TERM_NOTES_SYNC=off` turns it on for a machine: it reads and writes only what these rules let the agent read and write, follows no link, skips files with other hard links, and touches no name that begins with a dot.
- Workspace sync follows these rules too: a protected path inside `~/workspace` is neither uploaded nor written by a pull (the repo keeps what it already has there), and a workspace folder the agent may not write is not synced on that machine.
- Known limits: the temp folders are shared with other processes; a program written for it could still ask other macOS services to act on its behalf (the blocked tools cover the common ones); `npm install` needs `~/.npm` granted read-write; with the keychain blocked, `git push` cannot use your saved GitHub login (with `"keychain": true` it can, as can anything else saved there); GitHub goes through the PiTerm App instead (any branch but protected ones).

The plist pins the current `node` and `PATH`, so re-run `install.sh` after switching Node versions. On a Mac set up before the synced folder was renamed, `install.sh` also moves `~/notes` to `~/workspace` (with the runner stopped) and points `access.jsonc`'s grants and deny paths at it, keeping the old file as `access.jsonc.bak`; it stops if both folders exist. A runner whose synced folder changes, or is missing, restores the repo's files into it rather than committing them as deleted. Under launchd, macOS may ask before `node` can read `~/Documents`, `~/Desktop`, or `~/Downloads`. Grant it in System Settings → Privacy & Security if the agent needs those folders.
