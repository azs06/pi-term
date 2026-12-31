#!/bin/bash
# Installs the pi-term runner as a service that starts at login and restarts if it crashes: a launchd agent on
# macOS, a systemd user unit on Linux (WSL 2 included, with systemd turned on). Re-run after moving the repo or
# switching Node versions (both pin the paths).
# This is the way for a checkout. An installed pt has its own: pt onboard (docs/runner.md).
#   PI_TERM_URL=<address> ./runner/install.sh [name] [--pair] [--grant <path>] [--grant-read <path>] [--browser | --no-browser] [--sandbox-tools=auto|system|bundled]
#   name            the machine id (default PI_TERM_RUNNER, else the one runner.json names, else "mac" on macOS; on
#                   Linux one of them is required, or --pair)
#   --pair          pair this machine through the web first (runner/pair.ts): prints a code to approve in PiTerm's
#                   Settings → Machines → Add machine (or with `pt pair <code>`), saves its credential and runner.json, then installs.
#                   The approval names the machine, so it takes no name.
#   --grant <path>       grant a read-write folder in ~/.config/pi-term/access.jsonc (repeatable; e.g. ~/pi-term-sessions)
#   --grant-read <path>  grant a read-only folder in ~/.config/pi-term/access.jsonc (repeatable)
#
#   PI_TERM_URL     your PiTerm's address: needed the first time, then kept in runner.json (--pair) and the service.
#
# The machine id is the name given, else PI_TERM_RUNNER, else the one runner.json names (a machine paired with --pair),
# else "mac" on macOS (a Mac paired with `pt runner-token` before runner.json existed). Off macOS there is no "mac"
# default: a second machine connecting as "mac" would evict the Mac's runner.
#
# Optional, macOS only: a headless browser for the agent's screenshot tool (Google's chrome-headless-shell, about
# 105 MB), kept in ~/.local/share/pi-term/browser. The first run asks; the answer is kept in
# ~/.config/pi-term/screenshot-browser and not asked again. With "yes", every re-run installs the build pinned below if
# it isn't there and working, and removes other versions. (On Linux the screenshot tool uses a Chromium on the PATH.)
#   --browser       install it (the build pinned below), and remember that
#   --no-browser    remove it, and remember that
#   PI_TERM_BROWSER=yes|no does the same as the flags (a flag wins). With no terminal to ask (a script, CI) and no
#   answer kept, the browser is skipped and not remembered, so a later run in a terminal still asks.
#
# Linux and WSL: the runner's sandbox is bubblewrap (bwrap), with pasta (from passt) for commands' network. It uses the
# machine's own copies when they work, else pi-term's: static builds pinned by runner/sandbox-tools.json, which this
# downloads (no sudo) into ~/.local/share/pi-term/sandbox-tools/<version>, checking each one's sha256 before it is made
# executable. Where AppArmor restricts user namespaces (Ubuntu 23.10 and later) no copy in a user's folder can run, so it
# prints the one sudo command that installs the pi-term-sandbox package instead (Debian's bubblewrap and passt, with
# AppArmor profiles for them).
#   --sandbox-tools=auto     the machine's own, else pi-term's (the default)
#   --sandbox-tools=system   only the machine's own; removes pi-term's
#   --sandbox-tools=bundled  pi-term's, downloaded whatever the machine has, and tried first
#   The choice is kept in ~/.config/pi-term/sandbox-tools, where the runner reads it; auto keeps none.
#   PI_TERM_SANDBOX_TOOLS_URL=<URL or folder> takes the files from there instead of the release (tests, offline
#   installs): the release's file names (bwrap-x86_64, pasta-aarch64, pi-term-sandbox_<v>_all.deb), checked the same.
set -euo pipefail

BROWSER_CHOICE=""
SANDBOX_TOOLS=""
PAIR=""
NAME=""
GRANTS=()
while [ $# -gt 0 ]; do
	arg="$1"
	shift
	case "$arg" in
		--browser) BROWSER_CHOICE=yes ;;
		--no-browser) BROWSER_CHOICE=no ;;
		--pair) PAIR=yes ;;
		--grant)
			[ $# -gt 0 ] || { echo "--grant requires a path (e.g. --grant ~/pi-term-sessions)" >&2; exit 2; }
			GRANTS+=("read-write" "$1")
			shift
			;;
		--grant=*)
			GRANTS+=("read-write" "${arg#--grant=}")
			;;
		--grant-read)
			[ $# -gt 0 ] || { echo "--grant-read requires a path (e.g. --grant-read ~/code)" >&2; exit 2; }
			GRANTS+=("read" "$1")
			shift
			;;
		--grant-read=*)
			GRANTS+=("read" "${arg#--grant-read=}")
			;;
		--sandbox-tools=system | --sandbox-tools=bundled | --sandbox-tools=auto) SANDBOX_TOOLS="${arg#--sandbox-tools=}" ;;
		--sandbox-tools*) echo "--sandbox-tools takes system, bundled or auto (got: $arg)" >&2; exit 2 ;;
		-*) echo "unknown option: $arg (options: --pair, --grant <path>, --grant-read <path>, --browser, --no-browser, --sandbox-tools=system|bundled|auto)" >&2; exit 2 ;;
		*)
			[ -z "$NAME" ] || { echo "one machine name only (got \"$NAME\" and \"$arg\")" >&2; exit 2; }
			NAME="$arg"
			;;
	esac
done
# The approval names a machine paired with --pair; a name given too would point the service at another id.
[ -z "$PAIR" ] || [ -z "$NAME" ] || { echo "--pair takes no name: the machine is named when its code is approved" >&2; exit 2; }
if [ -z "$BROWSER_CHOICE" ]; then
	case "${PI_TERM_BROWSER:-}" in
		"") ;;
		yes | 1 | true) BROWSER_CHOICE=yes ;;
		no | 0 | false) BROWSER_CHOICE=no ;;
		*) echo "PI_TERM_BROWSER must be yes or no (got: $PI_TERM_BROWSER)" >&2; exit 2 ;;
	esac
fi

REPO="$(cd "$(dirname "$0")/.." && pwd)"
NODE="$(command -v node)"
OS="$(uname -s)"
if [ "$OS" != Darwin ] && [ "$OS" != Linux ]; then
	echo "the runner installs on macOS and Linux only (this is $OS)" >&2
	exit 1
fi

"$NODE" -e 'const [major] = process.versions.node.split(".").map(Number); process.exit(major >= 24 ? 0 : 1)' \
	|| { echo "node >= 24 required (found $("$NODE" --version))" >&2; exit 1; }
# What this machine must have to run the runner (on Linux: no WSL 1, a systemd user session), and where its service
# goes. Checked before a machine is paired (--pair), so one that can't run the runner isn't left paired, with a
# credential and no service; otherwise once its name is known, as before.
PLATFORM_CHECKED=""
check_platform() {
	[ -z "$PLATFORM_CHECKED" ] || return 0
	PLATFORM_CHECKED=yes
	ACCESS="$HOME/.config/pi-term/access.jsonc"

	if [ "$OS" = Darwin ]; then
		LABEL=com.pi-term.runner
		PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
		LOG="$HOME/Library/Logs/pi-term-runner.log"
		mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"
	else
		# WSL is Linux with differences the runner checks for (runner/install-report.ts reports them, one key=value per line):
		# WSL 1 cannot run the sandbox, systemd is off unless /etc/wsl.conf turns it on, Windows folders are on the PATH, and
		# the Windows drives under /mnt are slow. A report that fails, or names no Linux, stops here: guessing plain Linux
		# would skip the WSL 1 refusal and put the Windows folders on the unit's PATH.
		REPORT="$("$NODE" "$REPO/runner/install-report.ts" "$REPO" "$ACCESS")" \
			|| { echo "could not tell what kind of Linux this is: runner/install-report.ts failed (its error is above)" >&2; exit 1; }
		REPORTED_OS=""
		WSL=""
		WSL_SYSTEMD=""
		DISTRO=""
		UNIT_PATH="$PATH"
		USERNS=""
		SLOW=()
		while IFS= read -r line; do
			case "$line" in
				os=*) REPORTED_OS="${line#os=}" ;;
				wsl=*) WSL="${line#wsl=}" ;;
				systemd=*) WSL_SYSTEMD="${line#systemd=}" ;;
				distro=*) DISTRO="${line#distro=}" ;;
				path=*) UNIT_PATH="${line#path=}" ;;
				userns=*) USERNS="${line#userns=}" ;;
				slow=*) SLOW+=("${line#slow=}") ;;
			esac
		done <<< "$REPORT"
		if [ "$REPORTED_OS" != linux ] && [ "$REPORTED_OS" != wsl ]; then
			echo "could not tell what kind of Linux this is: runner/install-report.ts printed no os=linux or os=wsl line (it printed: ${REPORT:-nothing})" >&2
			exit 1
		fi
		if [ "$WSL" = 1 ]; then
			echo "this is WSL 1, which has no Linux kernel namespaces, so the runner's sandbox (bubblewrap) cannot run here." >&2
			echo "  convert the distro to WSL 2, in Windows: wsl.exe --set-version ${DISTRO:-<distro>} 2 (wsl.exe -l -v lists them); then run this again" >&2
			exit 1
		fi
		for folder in ${SLOW[@]+"${SLOW[@]}"}; do
			echo "warning: $folder is on a Windows drive: slow for git and builds, and its file permissions are not real. Keep it in the Linux file system (such as ~/code) instead" >&2
		done
		UNIT=pi-term-runner.service
		UNIT_FILE="$HOME/.config/systemd/user/$UNIT"
		if ! systemctl --user show-environment >/dev/null 2>&1; then
			if [ "$WSL" = 2 ] && [ "$WSL_SYSTEMD" = configured ]; then
				echo "systemd is turned on in /etc/wsl.conf but not running yet: restart WSL (in Windows: wsl.exe --shutdown), open the distro again, and run this again" >&2
			elif [ "$WSL" = 2 ] && [ "$WSL_SYSTEMD" != running ]; then
				cat >&2 <<-SYSTEMD
	systemd is off in this WSL distro, and the runner runs as a systemd user unit. Turn it on in /etc/wsl.conf:
	  printf '[boot]\nsystemd=true\n' | sudo tee -a /etc/wsl.conf
	(or add systemd=true to its [boot] section if it has one), restart WSL (in Windows: wsl.exe --shutdown), open the
	distro again, and run this again. Until then you can run the runner by hand: PI_TERM_RUNNER=${NAME:-${PI_TERM_RUNNER:-<name>}} node runner/main.ts
	SYSTEMD
			else
				echo "no systemd user session (systemctl --user fails); log in through a normal session or ssh, not su/sudo" >&2
			fi
			exit 1
		fi
		mkdir -p "$(dirname "$UNIT_FILE")"
	fi
}
# Pairing waits for the user to approve the code; it refuses a folder that holds a credential already. It runs before
# the name is looked for: the approval names the machine, in runner.json.
if [ -n "$PAIR" ]; then
	[ -n "${PI_TERM_URL:-}" ] || { echo "which PiTerm? Run this again with its address: PI_TERM_URL=https://pi.example.com $0 --pair" >&2; exit 1; }
	check_platform
	PI_TERM_HOME="$HOME/.config/pi-term" "$NODE" "$REPO/runner/main.ts" --pair || exit 1
fi
[ -s "$HOME/.config/pi-term/runner-token" ] || { echo "missing ~/.config/pi-term/runner-token (pair this machine with: PI_TERM_URL=<address> $0 --pair, or mint one with: npm run pt -- runner-token ${NAME:-${PI_TERM_RUNNER:-<name>}})" >&2; exit 1; }
# What runner.json says (empty when there is none): the plist or unit names the same machine and Worker the runner
# would. One that is there but unreadable stops the install, as it stops the runner (runner/pair.ts): never a service
# that says mac.
if [ -e "$HOME/.config/pi-term/runner.json" ]; then
	"$NODE" -e 'const v = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); process.exit(v !== null && typeof v === "object" && typeof v.id === "string" && /^[a-z0-9][a-z0-9-]{0,62}$/.test(v.id) ? 0 : 1)' "$HOME/.config/pi-term/runner.json" 2>/dev/null \
		|| { echo "$HOME/.config/pi-term/runner.json names no machine id: fix or remove it (and runner-token), then pair again with: PI_TERM_URL=<address> $0 --pair" >&2; exit 1; }
fi
paired() {
	"$NODE" -e 'try { const v = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))[process.argv[2]]; if (typeof v === "string") process.stdout.write(v); } catch {}' "$HOME/.config/pi-term/runner.json" "$1"
}
RUNNER="${NAME:-${PI_TERM_RUNNER:-$(paired id)}}"
if [ -z "$RUNNER" ]; then
	if [ "$OS" = Darwin ]; then
		RUNNER=mac
	else
		echo "usage: $0 <name>, or set PI_TERM_RUNNER: this machine's id (mint its credential here with: npm run pt -- runner-token <name>), or pair it through the web with: PI_TERM_URL=<address> $0 --pair. The machine named \"mac\" is your computer: use that name only if this is it and no Mac runs a runner" >&2
		exit 1
	fi
fi
# The address: PI_TERM_URL, else the one saved at pairing, else the one the service there now uses. A machine paired when
# there was a default address has it only in its service.
service_url() {
	if [ "$OS" = Darwin ]; then
		sed -n 's#.*<key>PI_TERM_URL</key><string>\([^<]*\)</string>.*#\1#p' "$HOME/Library/LaunchAgents/com.pi-term.runner.plist" 2>/dev/null || true
	else
		sed -n 's#^Environment="PI_TERM_URL=\([^"]*\)"$#\1#p' "$HOME/.config/systemd/user/pi-term-runner.service" 2>/dev/null || true
	fi
}
URL="${PI_TERM_URL:-$(paired url)}"
URL="${URL:-$(service_url)}"
if [ -z "$URL" ]; then
	echo "which PiTerm is this machine for? Run this again with its address: PI_TERM_URL=https://pi.example.com $0" >&2
	exit 1
fi
# Both go into the plist or the unit as they are.
[[ "$RUNNER" =~ ^[a-z0-9][a-z0-9-]*$ ]] || { echo "machine id \"$RUNNER\": use lowercase letters, digits and '-'" >&2; exit 1; }
[[ "$URL" =~ ^https?://[A-Za-z0-9.:-]+(/[A-Za-z0-9._~/-]*)?$ ]] || { echo "PI_TERM_URL \"$URL\" is not a plain http(s) address" >&2; exit 1; }
PAIRED_ID="$(paired id)"
if [ -n "$PAIRED_ID" ] && [ "$RUNNER" != "$PAIRED_ID" ]; then
	echo "warning: installing as \"$RUNNER\", but $HOME/.config/pi-term/runner.json says this machine is \"$PAIRED_ID\" and its credential is for that id" >&2
fi

check_platform

# Stop the runner and wait until it has exited (bootstrapping while the old one is still going fails).
stop_runner() {
	launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
	for _ in $(seq 1 40); do
		launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || return 0
		sleep 0.5
	done
	echo "the runner did not stop; try again" >&2
	exit 1
}

# The synced folder was ~/notes; it is ~/workspace now. Move it once, with the runner stopped so nothing syncs
# halfway, and point the access config's grants and deny paths at the new place (the old file is kept as .bak).
# Only Macs ran the runner back then; elsewhere ~/notes is the user's own folder.
if [ "$OS" = Darwin ] && [ -d "$HOME/notes" ] && [ ! -L "$HOME/notes" ]; then
	if [ -e "$HOME/workspace" ]; then
		echo "both ~/notes and ~/workspace exist: move what you want to keep into ~/workspace, remove ~/notes, and run this again" >&2
		exit 1
	fi
	stop_runner
	mv "$HOME/notes" "$HOME/workspace"
	echo "moved ~/notes to ~/workspace"
	if [ -e "$ACCESS" ]; then
		cp -p "$ACCESS" "$ACCESS.bak"
		# Not sed -i: GNU and BSD sed disagree on its argument. Writing into the existing file keeps its mode.
		sed -E -e 's#"~/notes(/|")#"~/workspace\1#g' -e "s#\"$HOME/notes(/|\")#\"$HOME/workspace\\1#g" "$ACCESS.bak" > "$ACCESS"
		echo "updated $ACCESS for ~/workspace (the old one is $ACCESS.bak)"
	fi
fi
if [ -e "$ACCESS" ] && ! grep -q -e '"~/workspace"' -e "\"$HOME/workspace\"" "$ACCESS"; then
	echo "warning: $ACCESS does not grant ~/workspace, so the workspace will not sync on this machine" >&2
fi

# The folders the agent may use; everything else is denied. Written once, never overwritten.
FRESH_ACCESS=""
if [ ! -e "$ACCESS" ]; then
	FRESH_ACCESS=yes
	mkdir -p "$HOME/workspace" "$(dirname "$ACCESS")"
	cat > "$ACCESS" <<ACCESS
{
  // Folders the agent may use: "read" or "read-write". Everything else is denied. Edits apply to the next tool call.
  // "note" (optional) tells the agent what a folder is, e.g. "note": "your own source code".
  "folders": [
    { "path": "~/workspace", "access": "read-write" }
  ]
}
ACCESS
	chmod 600 "$ACCESS"
	echo "wrote $ACCESS (grants ~/workspace only; edit it or re-run with --grant <path> to grant more)"
fi
# On a fresh interactive install with no --grant flags, optionally ask whether to grant a folder for local coding sessions.
if [ -n "$FRESH_ACCESS" ] && [ "${#GRANTS[@]}" -eq 0 ] && [ -t 0 ]; then
	cat <<ASK

Local coding sessions (optional): coding sessions need a read-write folder outside ~/workspace (each session uses a separate clone; push to share work).
ASK
	read -r -p "Grant one now? Enter a path, y for ~/pi-term-sessions, or press Enter to skip (add later with --grant <path>). [y/path/N] " SESSION_GRANT || SESSION_GRANT=""
	case "$SESSION_GRANT" in
		"" | n | N | no | NO) ;;
		y | Y | yes | YES) GRANTS+=("read-write" "~/pi-term-sessions") ;;
		*) GRANTS+=("read-write" "$SESSION_GRANT") ;;
	esac
fi
if [ "${#GRANTS[@]}" -gt 0 ]; then
	"$NODE" "$REPO/runner/grant-cli.ts" "$ACCESS" "${GRANTS[@]}" || exit 2
fi
# The screenshot browser. It lives outside every folder the agent may be granted, and the runner's sandbox lets commands
# read it but not write it (runner/access.ts); the screenshot tool looks for it at $BROWSER_DIR/current
# (src/screenshot.ts). Not the user's Chrome: the sandbox can't load Chrome from /Applications, and a throwaway headless
# build never touches their profile. Done before the runner is restarted, so it keeps serving during the download.
BROWSER_DIR="$HOME/.local/share/pi-term/browser"
BROWSER_CHOICE_FILE="$HOME/.config/pi-term/screenshot-browser"
# The Chrome for Testing build, pinned like the installer, so a new one arrives with a change here and not unseen. It
# opens web pages, so bump it to the current stable one (googlechromelabs.github.io/chrome-for-testing) now and then.
BROWSER_BUILD=158.0.8127.88
# @puppeteer/browsers and every package it needs, at the versions and hashes its package-lock.json records (it needs
# Node >= 22.12; we require 24). Installed fresh for each download, without install scripts, and deleted after.
BROWSER_INSTALLER="$REPO/runner/browser-installer"
STAGE=""

# Whether the browser at $1 runs at all: prints its --version, given 60 s (the first start of a new download is slow
# while macOS checks it).
browser_runs() {
	"$NODE" -e 'const r = require("node:child_process").spawnSync(process.argv[1], ["--version"], { timeout: 60_000, stdio: ["ignore", "pipe", "ignore"] });
if (r.status !== 0) process.exit(1);
console.log(String(r.stdout).trim());' "$1"
}

# Puts $1 at $2 in one step (rename(2)), replacing a symlink there rather than following it.
replace() {
	"$NODE" -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$1" "$2"
}

# Whether the folders above the runner's data (the browser, the sandbox tools), up to the home folder, and any given,
# are real folders or not there yet. Never through a symlink: the runner won't use them anywhere else
# (runner/access.ts, runner/sandbox-tools.ts), and nothing is written or deleted where one points.
folders_are_real() {
	local dir
	for dir in "$HOME/.local" "$HOME/.local/share" "$HOME/.local/share/pi-term" "$@"; do
		if [ -L "$dir" ] || { [ -e "$dir" ] && [ ! -d "$dir" ]; }; then
			echo "$dir is a symlink or a file; the runner's files go only in real folders (move it away and run this again)" >&2
			return 1
		fi
	done
}

# Removes every version in $1 but $2.
prune_browsers() {
	local old
	rm -f "$1/chrome-headless-shell/.metadata" || return 1
	for old in "$1"/chrome-headless-shell/*; do
		[ "$(basename "$old")" = "$2" ] || rm -rf "$old" || return 1
	done
}

# Downloads the pinned chrome-headless-shell into $STAGE, checks it runs, moves it in beside the version in use, then
# points `current` at it. Until that last step, the version in use stays as it was.
stage_browser() {
	local root="$1" out exe dir rel name version
	echo "downloading chrome-headless-shell $BROWSER_BUILD into $root ..."
	mkdir "$STAGE/installer" || return 1
	cp "$BROWSER_INSTALLER/package.json" "$BROWSER_INSTALLER/package-lock.json" "$STAGE/installer/" || return 1
	(cd "$STAGE/installer" && npm_config_update_notifier=false npm ci --ignore-scripts --no-audit --no-fund --loglevel=error >&2) || return 1
	# The installer prints "<browser>@<version> <path to the binary>" last; the path is taken from it rather than built
	# from folder names, which differ by chip (mac_arm-<v>/…-mac-arm64 or mac-<v>/…-mac-x64).
	out="$("$STAGE/installer/node_modules/.bin/browsers" install "chrome-headless-shell@$BROWSER_BUILD" --path "$STAGE/download")" || return 1
	exe="${out##*$'\n'}"
	exe="${exe#* }"
	[ "$(basename "$exe")" = chrome-headless-shell ] && [ -x "$exe" ] || { echo "the installer gave no browser: $out" >&2; return 1; }
	dir="$(cd "$(dirname "$exe")" && pwd -P)" || return 1
	rel="${dir#"$STAGE/download"/}"
	case "$rel" in chrome-headless-shell/*-"$BROWSER_BUILD"/*) ;; *) echo "the browser is not where expected: $dir" >&2; return 1 ;; esac
	version="$(browser_runs "$exe")" || { echo "the downloaded browser does not run ($exe)" >&2; return 1; }
	name="${rel#chrome-headless-shell/}"
	name="${name%%/*}"
	mkdir -p "$root/chrome-headless-shell" || return 1
	# One there already is broken or partial (a working one in use would have been kept): set it aside first.
	if [ -e "$root/chrome-headless-shell/$name" ] || [ -L "$root/chrome-headless-shell/$name" ]; then
		mv "$root/chrome-headless-shell/$name" "$STAGE/replaced" || return 1
	fi
	mv "$STAGE/download/chrome-headless-shell/$name" "$root/chrome-headless-shell/$name" || return 1
	# A relative link, so it still points right if the home folder is renamed; to the folder, so the binary finds the
	# files next to it.
	ln -s "$rel" "$STAGE/current" && replace "$STAGE/current" "$root/current" || return 1
	prune_browsers "$root" "$name" || return 1
	echo "screenshot browser ready: $version"
}

# Installs the pinned chrome-headless-shell, or keeps the one there when it is that build and runs, and removes other
# versions. Returns non-zero on any failure, leaving the version in use and `current` as they were.
install_browser() {
	local root dir rel version status=0
	folders_are_real "$BROWSER_DIR" || return 1
	mkdir -p "$BROWSER_DIR" || return 1
	root="$(cd "$BROWSER_DIR" && pwd -P)" || return 1
	[ "$root" = "$(cd "$HOME" && pwd -P)/.local/share/pi-term/browser" ] || { echo "$BROWSER_DIR is not at its own path ($root)" >&2; return 1; }
	# What an earlier run left if it was killed (an interrupt cleans up after itself).
	rm -rf "$root"/.staging.* || return 1
	# The pinned build in use, in this folder, and running: kept.
	dir="$(cd "$root/current" 2>/dev/null && pwd -P)" || dir=""
	case "$dir" in
		"$root/chrome-headless-shell/"*-"$BROWSER_BUILD"/*)
			if version="$(browser_runs "$dir/chrome-headless-shell")"; then
				rel="${dir#"$root/chrome-headless-shell/"}"
				prune_browsers "$root" "${rel%%/*}" || return 1
				echo "screenshot browser ready: $version"
				return 0
			fi
			;;
	esac
	# The download goes to a folder of its own beside the browser (the same disk, so moving it in is a rename), deleted
	# whatever happens, unless the script is killed outright; the next run deletes it then.
	STAGE="$(mktemp -d "$root/.staging.XXXXXX")" || return 1
	trap 'rm -rf "$STAGE"' EXIT
	trap 'rm -rf "$STAGE"; exit 130' INT
	trap 'rm -rf "$STAGE"; exit 143' TERM
	trap 'rm -rf "$STAGE"; exit 129' HUP
	stage_browser "$root" || status=1
	rm -rf "$STAGE"
	trap - EXIT INT TERM HUP
	return "$status"
}

if [ "$OS" = Darwin ]; then
	if [ -z "$BROWSER_CHOICE" ] && [ -s "$BROWSER_CHOICE_FILE" ]; then
		BROWSER_CHOICE="$(cat "$BROWSER_CHOICE_FILE")"
		case "$BROWSER_CHOICE" in yes | no) ;; *) BROWSER_CHOICE="" ;; esac
	fi
	if [ -z "$BROWSER_CHOICE" ] && [ -t 0 ]; then
		cat <<ASK

Screenshots (optional): the agent's screenshot tool needs a headless browser on this Mac to look at pages, such as your own dev server.
This downloads Google's chrome-headless-shell (Chrome for Testing, about 105 MB) into ~/.local/share/pi-term/browser, a folder only the runner uses.
It never opens a window, and it is not your Chrome: none of your Chrome profile, logins or history is involved.
ASK
		read -r -p "Install it? You can change this later with --browser or --no-browser. [y/N] " reply || reply=""
		case "$reply" in [yY] | [yY][eE][sS]) BROWSER_CHOICE=yes ;; *) BROWSER_CHOICE=no ;; esac
	fi
	case "$BROWSER_CHOICE" in
		"") echo "screenshot browser: not set up (no terminal to ask); to add it, run: $0 --browser" ;;
		no)
			echo no > "$BROWSER_CHOICE_FILE"
			# Never through a symlink above it; a symlink in its place is removed itself, not what it points at.
			if ! folders_are_real; then
				echo "warning: left $BROWSER_DIR alone" >&2
			elif [ -e "$BROWSER_DIR" ] || [ -L "$BROWSER_DIR" ]; then
				rm -rf "$BROWSER_DIR"
				rmdir "$(dirname "$BROWSER_DIR")" 2>/dev/null || true
				echo "removed the screenshot browser ($BROWSER_DIR)"
			fi
			;;
		yes)
			echo yes > "$BROWSER_CHOICE_FILE"
			# A failed download must not stop the runner from being installed.
			install_browser || echo "warning: could not install the screenshot browser; the runner is installed without it (run this again to retry)" >&2
			;;
	esac
elif [ "$BROWSER_CHOICE" = yes ]; then
	echo "screenshot browser: not on $OS; the screenshot tool uses a Chromium on the PATH (chromium, chromium-browser or google-chrome)" >&2
fi

if [ "$OS" != Darwin ]; then
	# Shell and file tools run under bubblewrap; without it they fail (never unconfined). Each command gets its own network
	# namespace, which pasta (from passt) connects to the internet; without it, commands still run, offline. The machine's
	# own copies first, else pi-term's (runner/sandbox-tools.json). Which ones, and whether they work, is the runner's own
	# probe's answer (runner/sandbox-probe.ts, as the unit runs the runner: its working directory and PATH), so this
	# script never looks a program up, or runs one, by rules of its own.
	MANIFEST="$REPO/runner/sandbox-tools.json"
	SANDBOX_TOOLS_ROOT="$HOME/.local/share/pi-term/sandbox-tools"
	STATE_DIR="$HOME/.config/pi-term"
	SANDBOX_TOOLS_CHOICE_FILE="$STATE_DIR/sandbox-tools"
	# Where the runner runs the copies of pi-term's it checked (runner/access.ts bundledRunFrom).
	STAGED_TOOLS="$STATE_DIR/sandbox/tools"
	# One value from the manifest by its dotted path, or nothing.
	pinned() {
		"$NODE" -e 'let v = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); for (const k of process.argv[2].split(".")) v = v?.[k]; if (typeof v === "string" || typeof v === "number") process.stdout.write(String(v));' "$MANIFEST" "$1"
	}
	sha256_of() {
		"$NODE" -e 'process.stdout.write(require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync(process.argv[1])).digest("hex"))' "$1"
	}
	# Copies $1 (an http(s) URL, a file:// URL or a path) to $2.
	fetch() {
		case "$1" in
			https://* | http://*) curl -fsSL --retry 2 -o "$2" "$1" ;;
			file://*) cp -- "${1#file://}" "$2" ;;
			/*) cp -- "$1" "$2" ;;
			*) echo "not a URL or an absolute path: $1" >&2; return 1 ;;
		esac
	}
	# Where a release file comes from: PI_TERM_SANDBOX_TOOLS_URL's folder or URL when set, else the manifest's URL ($2).
	source_of() {
		if [ -n "${PI_TERM_SANDBOX_TOOLS_URL:-}" ]; then printf '%s/%s' "${PI_TERM_SANDBOX_TOOLS_URL%/}" "$1"; else pinned "$2"; fi
	}
	# The runner's probe (runner/sandbox-probe.ts): sets BWRAP and PASTA to the copies the runner will use, BWRAP_FROM and
	# PASTA_FROM to whose they are, or BWRAP_ERROR and PASTA_ERROR to why there is none. pi-term's are the copies the
	# runner checked against the manifest and put in its state folder: what this ran is what the runner will run.
	probe_sandbox() {
		local report line
		BWRAP="" BWRAP_FROM="" BWRAP_ERROR="" PASTA="" PASTA_FROM="" PASTA_ERROR=""
		if ! report="$(cd "$REPO" && PATH="$UNIT_PATH" "$NODE" "$REPO/runner/sandbox-probe.ts" "$STATE_DIR")"; then
			BWRAP_ERROR="runner/sandbox-probe.ts failed (its error is above)"
			return 0
		fi
		while IFS= read -r line; do
			case "$line" in
				bwrap=*) BWRAP="${line#bwrap=}" ;;
				bwrap_from=*) BWRAP_FROM="${line#bwrap_from=}" ;;
				bwrap_error=*) BWRAP_ERROR="${line#bwrap_error=}" ;;
				pasta=*) PASTA="${line#pasta=}" ;;
				pasta_from=*) PASTA_FROM="${line#pasta_from=}" ;;
				pasta_error=*) PASTA_ERROR="${line#pasta_error=}" ;;
			esac
		done <<< "$report"
		[ "$BWRAP_FROM" = bundled ] && BWRAP_FROM="pi-term's" || BWRAP_FROM="the system's"
		[ "$PASTA_FROM" = bundled ] && PASTA_FROM="pi-term's" || PASTA_FROM="the system's"
	}
	case "$(uname -m)" in
		x86_64 | amd64) TOOLS_ARCH=x86_64 ;;
		aarch64 | arm64) TOOLS_ARCH=aarch64 ;;
		*) TOOLS_ARCH="" ;;
	esac
	TOOLS_VERSION="$(pinned version)"
	[ -n "$TOOLS_VERSION" ] || { echo "cannot read $MANIFEST" >&2; exit 1; }
	TOOLS_DIR="$SANDBOX_TOOLS_ROOT/$TOOLS_VERSION"

	# The folders above $SANDBOX_TOOLS_ROOT, made 755 where this makes them (whatever the umask): the runner refuses pi-term's
	# tools under a folder others could write (runner/sandbox-tools.ts). The runner's data folder is pi-term's own, so no
	# one else may write it. Then $SANDBOX_TOOLS_ROOT itself, 755 too.
	make_tools_root() {
		local dir
		folders_are_real "$SANDBOX_TOOLS_ROOT" || return 1
		for dir in "$HOME/.local" "$HOME/.local/share" "$HOME/.local/share/pi-term" "$SANDBOX_TOOLS_ROOT"; do
			[ -d "$dir" ] || mkdir -m 0755 "$dir" || return 1
		done
		chmod go-w "$HOME/.local/share/pi-term" && chmod 0755 "$SANDBOX_TOOLS_ROOT"
	}

	# Downloads pi-term's bwrap and pasta for this machine into $TOOLS_DIR, keeping a copy there that is the pinned one.
	# Each goes to a staging folder beside it first, is checked against the manifest's sha256, made executable only then,
	# and renamed into place (rename(2), so the runner never sees half a file, and a symlink there is replaced, not
	# followed). Folders are made 755 whatever the umask: the runner refuses a copy others could have replaced. Other
	# versions are removed. Returns non-zero, saying why, on any failure.
	install_sandbox_tools() {
		local root stage name want got from status=0
		[ -n "$TOOLS_ARCH" ] || { echo "pi-term has no sandbox tools for this architecture ($(uname -m))" >&2; return 1; }
		folders_are_real "$SANDBOX_TOOLS_ROOT" "$TOOLS_DIR" && make_tools_root || return 1
		mkdir -p "$TOOLS_DIR" && chmod 0755 "$TOOLS_DIR" || return 1
		root="$(cd "$SANDBOX_TOOLS_ROOT" && pwd -P)" || return 1
		[ "$root" = "$(cd "$HOME" && pwd -P)/.local/share/pi-term/sandbox-tools" ] || { echo "$SANDBOX_TOOLS_ROOT is not at its own path ($root)" >&2; return 1; }
		rm -rf "$root"/.staging.* || return 1
		stage="$(mktemp -d "$root/.staging.XXXXXX")" || return 1
		trap 'rm -rf "$stage"' EXIT
		trap 'rm -rf "$stage"; exit 130' INT
		trap 'rm -rf "$stage"; exit 143' TERM
		trap 'rm -rf "$stage"; exit 129' HUP
		for name in bwrap pasta; do
			want="$(pinned "tools.$name.binaries.$TOOLS_ARCH.sha256")"
			[ -n "$want" ] || { echo "runner/sandbox-tools.json pins no $name for $TOOLS_ARCH" >&2; status=1; break; }
			if [ -f "$TOOLS_DIR/$name" ] && [ ! -L "$TOOLS_DIR/$name" ] && [ "$(sha256_of "$TOOLS_DIR/$name")" = "$want" ]; then
				chmod 0755 "$TOOLS_DIR/$name" || { status=1; break; }
				continue
			fi
			from="$(source_of "$name-$TOOLS_ARCH" "tools.$name.binaries.$TOOLS_ARCH.url")"
			echo "downloading pi-term's $name ($(pinned "tools.$name.upstream"), $TOOLS_ARCH) from $from ..."
			fetch "$from" "$stage/$name" || { echo "could not download $from" >&2; status=1; break; }
			got="$(sha256_of "$stage/$name")"
			if [ "$got" != "$want" ]; then
				echo "$from is not the pinned build (sha256 $got, expected $want); not used" >&2
				status=1
				break
			fi
			chmod 0755 "$stage/$name" && replace "$stage/$name" "$TOOLS_DIR/$name" || { status=1; break; }
		done
		# pasta on x86_64 runs <itself>.avx2 when there is one; pi-term ships none, and the runner refuses pasta beside one.
		rm -rf "$TOOLS_DIR/pasta.avx2" "$stage"
		trap - EXIT INT TERM HUP
		[ "$status" = 0 ] || return 1
		for old in "$root"/*; do
			[ "$(basename "$old")" = "$TOOLS_VERSION" ] || rm -rf "$old" || return 1
		done
		echo "pi-term's sandbox tools are in $TOOLS_DIR"
	}

	# Removes pi-term's sandbox tools: the downloads (never through a symlink above them; a symlink in their place is
	# removed itself), and the checked copies the runner runs from its state folder (only those two names; the
	# --sandbox-tools answer beside them stays).
	remove_sandbox_tools() {
		if ! folders_are_real; then
			echo "warning: left $SANDBOX_TOOLS_ROOT alone" >&2
		elif [ -e "$SANDBOX_TOOLS_ROOT" ] || [ -L "$SANDBOX_TOOLS_ROOT" ]; then
			rm -rf "$SANDBOX_TOOLS_ROOT"
			rmdir "$HOME/.local/share/pi-term" 2>/dev/null || true
			echo "removed pi-term's sandbox tools ($SANDBOX_TOOLS_ROOT)"
		fi
		if [ -e "$STAGED_TOOLS/bwrap" ] || [ -e "$STAGED_TOOLS/pasta" ] || [ -L "$STAGED_TOOLS/bwrap" ] || [ -L "$STAGED_TOOLS/pasta" ]; then
			rm -f -- "$STAGED_TOOLS/bwrap" "$STAGED_TOOLS/pasta" "$STAGED_TOOLS/pasta.avx2"
			echo "removed the copies the runner ran them from ($STAGED_TOOLS)"
		fi
	}

	# Where AppArmor restricts user namespaces, only profiled programs may make one, and a profile for a copy in a
	# user's folder would let anything put there make one too. So: the pi-term-sandbox package, which needs sudo once.
	# Downloaded here (checked against its pinned sha256) when it can be; the command to run is printed, never run.
	# What the printed command runs as root, with the package ($1) and its sha256 ($2): copies it into a new folder only
	# root can write (mktemp -d, under sudo's reset environment, in /tmp), checks that copy, and hands apt that same file,
	# so nothing that can write the original can change what is checked or installed. The folder goes afterwards.
	ROOT_INSTALL='d="$(mktemp -d)" || exit 1; cp -- "$1" "$d/pi-term-sandbox.deb" && echo "$2  $d/pi-term-sandbox.deb" | sha256sum -c - && apt install "$d/pi-term-sandbox.deb"; s=$?; rm -rf "$d"; exit "$s"'
	offer_sandbox_package() {
		local file want from dest stage
		file="$(pinned deb.file)"
		want="$(pinned deb.sha256)"
		from="$(source_of "$file" deb.url)"
		cat >&2 <<PACKAGE
  AppArmor restricts unprivileged user namespaces here (kernel.apparmor_restrict_unprivileged_userns=1, Ubuntu 23.10
  and later): only programs with a profile may create one, so pi-term's downloaded copies cannot run either, and a
  profile for a folder you can write would lift the restriction for anything put there. The pi-term-sandbox package
  pulls in Debian's bubblewrap and passt and adds AppArmor profiles that let only /usr/bin/bwrap and /usr/bin/pasta
  create one, without giving what they run capabilities (as Ubuntu's own bwrap-userns-restrict does).
PACKAGE
		if ! command -v apt-get >/dev/null 2>&1; then
			echo "  It is a Debian package, and this system has no apt; give bwrap and pasta AppArmor profiles that allow userns instead." >&2
			return 0
		fi
		dest="$SANDBOX_TOOLS_ROOT/$file"
		if [ -n "$want" ] && make_tools_root 2>/dev/null && rm -rf "$SANDBOX_TOOLS_ROOT"/.staging.* \
			&& stage="$(mktemp -d "$SANDBOX_TOOLS_ROOT/.staging.XXXXXX")"; then
			trap 'rm -rf "$stage"' EXIT
			trap 'rm -rf "$stage"; exit 130' INT
			trap 'rm -rf "$stage"; exit 143' TERM
			trap 'rm -rf "$stage"; exit 129' HUP
			if fetch "$from" "$stage/$file" 2>/dev/null && [ "$(sha256_of "$stage/$file")" = "$want" ] && chmod 0644 "$stage/$file" && replace "$stage/$file" "$dest"; then
				rm -rf "$stage"
				trap - EXIT INT TERM HUP
				# The file waits in a folder this user's programs can write, and sudo may wait for a password: so the command
				# checks a copy only root can change, and installs that copy.
				cat >&2 <<PACKAGE
  Install it (downloaded and checked: sha256 $want), then run this again. The command copies it into a new folder
  only root can write, checks that copy against the same sha256, and installs that same copy:
    sudo sh -c '$ROOT_INSTALL' sh $(printf '%q' "$dest") $want
PACKAGE
				return 0
			fi
			rm -rf "$stage"
			trap - EXIT INT TERM HUP
		fi
		if [ -z "$want" ]; then
			echo "  runner/sandbox-tools.json pins no sha256 for $file, so it cannot be checked: update this checkout and run this again." >&2
			return 0
		fi
		cat >&2 <<PACKAGE
  Download it, then check it and install it as above (a copy only root can write, checked, then installed), and run
  this again:
    d="\$(mktemp -d)" && curl -fsSLo "\$d/$file" $(pinned deb.url) && sudo sh -c '$ROOT_INSTALL' sh "\$d/$file" $want
PACKAGE
	}

	if [ -z "$SANDBOX_TOOLS" ] && [ -s "$SANDBOX_TOOLS_CHOICE_FILE" ]; then
		SANDBOX_TOOLS="$(cat "$SANDBOX_TOOLS_CHOICE_FILE")"
		case "$SANDBOX_TOOLS" in system | bundled) ;; *) SANDBOX_TOOLS="" ;; esac
	fi
	SANDBOX_TOOLS="${SANDBOX_TOOLS:-auto}"
	if [ "$SANDBOX_TOOLS" = auto ]; then rm -f "$SANDBOX_TOOLS_CHOICE_FILE"; else echo "$SANDBOX_TOOLS" > "$SANDBOX_TOOLS_CHOICE_FILE"; fi
	# install-report.ts reads kernel.apparmor_restrict_unprivileged_userns from /proc, as the runner does.
	RESTRICTED=""
	[ "$USERNS" != restricted ] || RESTRICTED=yes

	# pi-term's, when the machine's are missing or fail (or asked for). Not where AppArmor restricts user namespaces,
	# where they cannot run, unless asked for. Then the runner's probe says which copies it will use.
	case "$SANDBOX_TOOLS" in
		system) remove_sandbox_tools ;;
		bundled)
			if install_sandbox_tools; then
				[ -z "$RESTRICTED" ] || echo "warning: AppArmor restricts user namespaces here, so pi-term's sandbox tools will probably be refused" >&2
			else
				echo "warning: could not install pi-term's sandbox tools (the reason is above)" >&2
			fi
			;;
	esac
	probe_sandbox
	if [ "$SANDBOX_TOOLS" = auto ] && { [ -z "$BWRAP" ] || [ -z "$PASTA" ]; }; then
		if [ -n "$RESTRICTED" ]; then
			echo "not downloading pi-term's sandbox tools: AppArmor restricts user namespaces here, so they could not run (see below)" >&2
		elif install_sandbox_tools; then
			probe_sandbox
		else
			echo "warning: could not install pi-term's sandbox tools (the reason is above)" >&2
		fi
	fi

	if [ -n "$BWRAP" ]; then
		echo "sandbox: bubblewrap $BWRAP ($BWRAP_FROM)"
	else
		echo "warning: no bubblewrap here can create a sandbox, so shell and file tools will fail on this machine." >&2
		[ -z "$BWRAP_ERROR" ] || echo "  $BWRAP_ERROR" >&2
		if [ -n "$RESTRICTED" ]; then
			offer_sandbox_package
		elif [ "$SANDBOX_TOOLS" = system ]; then
			echo "  install it (sudo apt install bubblewrap, or sudo dnf install bubblewrap) or let this download pi-term's (--sandbox-tools=auto), and run this again" >&2
		else
			echo "  check that user namespaces are enabled (sysctl user.max_user_namespaces, kernel.unprivileged_userns_clone)" >&2
		fi
	fi
	# pasta is probed with the bubblewrap commands run under; with none, there is nothing to say about it.
	if [ -n "$PASTA" ]; then
		echo "network for commands: pasta $PASTA ($PASTA_FROM)"
	elif [ -n "$BWRAP" ]; then
		echo "warning: no pasta here can create a network namespace, so the agent's commands will have no network on this machine." >&2
		[ -z "$PASTA_ERROR" ] || echo "  $PASTA_ERROR" >&2
		if [ -n "$RESTRICTED" ]; then
			[ -z "$BWRAP" ] || offer_sandbox_package
		elif [ "$SANDBOX_TOOLS" = system ]; then
			echo "  install passt (sudo apt install passt, or sudo dnf install passt) or let this download pi-term's (--sandbox-tools=auto), and run this again" >&2
		else
			echo "  pasta needs /dev/net/tun and user namespaces" >&2
		fi
	fi

	# systemd unit syntax: quote ExecStart and Environment values, double % (specifiers), and $$ in ExecStart
	# (variable expansion). WorkingDirectory takes the bare path.
	quoted() { local s="${1//\\/\\\\}"; s="${s//\"/\\\"}"; printf '"%s"' "${s//%/%%}"; }
	exec_quoted() { local s; s="$(quoted "$1")"; printf '%s' "${s//\$/\$\$}"; }
	cat > "$UNIT_FILE" <<UNIT
[Unit]
Description=pi-term runner

[Service]
ExecStart=$(exec_quoted "$NODE") $(exec_quoted "$REPO/runner/main.ts")
WorkingDirectory=${REPO//%/%%}
# A user unit starts with systemd's PATH; tool commands need the user's (git, node, ...). On WSL, without the
# Windows folders WSL appends (their programs never run in the sandbox).
Environment=$(quoted "PATH=$UNIT_PATH")
Environment=$(quoted "HOME=$HOME")
Environment=$(quoted "PI_TERM_URL=$URL")
Environment=$(quoted "PI_TERM_RUNNER=$RUNNER")
# Restart after crashes, but not after a clean exit (another runner already holds the lock).
Restart=on-failure
RestartSec=10
# 78 (EX_CONFIG): the runner has no name or no credential; restarting cannot fix that.
RestartPreventExitStatus=78

[Install]
WantedBy=default.target
UNIT
	systemctl --user daemon-reload
	systemctl --user enable "$UNIT"
	systemctl --user restart "$UNIT"
	echo "installed $UNIT as machine \"$RUNNER\" (logs: journalctl --user -u pi-term-runner)"
	# Without lingering, systemd stops user services at logout and starts them only at the next login.
	if loginctl enable-linger "${USER:-$(id -un)}" 2>/dev/null; then
		echo "enabled lingering, so the runner keeps running after you log out and starts at boot"
	else
		echo "warning: could not enable lingering, so the runner stops when you log out; run: sudo loginctl enable-linger ${USER:-$(id -un)}" >&2
	fi
	if [ "$WSL" = 2 ]; then
		# The runner starts with the distro, but WSL stops an idle distro, and the runner with it. Only Windows can keep
		# it up; this script changes nothing there.
		cat <<KEEPALIVE

WSL stops this distro soon after its last terminal closes, and the runner with it; it starts again with the distro.
To keep it running, on Windows (nothing here changes Windows):
  - in %UserProfile%\.wslconfig, keep the distro and WSL's VM up when idle, then run wsl.exe --shutdown once:
      [general]
      instanceIdleTimeout=-1
      [wsl2]
      vmIdleTimeout=-1
  - and to start it at login, a Task Scheduler task "At log on" whose action runs:
      wsl.exe -d ${DISTRO:-<distro>} --exec sleep infinity
See docs/runner-linux-wsl.md for WSL setup.
KEEPALIVE
	fi
	exit 0
fi

cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>$LABEL</string>
	<key>ProgramArguments</key>
	<array>
		<string>$NODE</string>
		<string>$REPO/runner/main.ts</string>
	</array>
	<key>WorkingDirectory</key><string>$REPO</string>
	<key>EnvironmentVariables</key>
	<dict>
		<!-- launchd starts with a bare PATH; tool commands need the user's (git, brew, node, ...). -->
		<key>PATH</key><string>$PATH</string>
		<key>HOME</key><string>$HOME</string>
		<key>PI_TERM_URL</key><string>$URL</string>
		<key>PI_TERM_RUNNER</key><string>$RUNNER</string>
	</dict>
	<key>RunAtLoad</key><true/>
	<!-- Restart after crashes, but not after a clean exit (another runner already holds the lock). -->
	<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
	<key>ThrottleInterval</key><integer>10</integer>
	<key>StandardOutPath</key><string>$LOG</string>
	<key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
PLIST

stop_runner
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "installed $LABEL (logs: $LOG)"
