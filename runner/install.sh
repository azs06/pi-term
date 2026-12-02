#!/bin/bash
# Installs the pi-term runner as a launchd agent: starts at login, restarts if it crashes.
# Re-run after moving the repo or switching Node versions (the plist pins both paths).
#
#   --pair          pair this machine through the web first (runner/pair.ts): prints a code to approve in PiTerm's
#                   Settings → Add machine (or with `pt pair <code>`), saves its credential and runner.json, then installs
#
# The runner id is PI_TERM_RUNNER, else the one runner.json names (a machine paired with --pair), else "mac" (a Mac
# paired with `pt runner-token` before runner.json existed).
#
# Optional: a headless browser for the agent's screenshot tool (Google's chrome-headless-shell, about 105 MB), kept in
# ~/.local/share/pi-term/browser. The first run asks; the answer is kept in ~/.config/pi-term/screenshot-browser and
# not asked again. With "yes", every re-run installs the build pinned below if it isn't there and working, and removes
# other versions.
#   --browser       install it (the build pinned below), and remember that
#   --no-browser    remove it, and remember that
#   PI_TERM_BROWSER=yes|no does the same as the flags (a flag wins). With no terminal to ask (a script, CI) and no
#   answer kept, the browser is skipped and not remembered, so a later run in a terminal still asks.
set -euo pipefail

BROWSER_CHOICE=""
PAIR=""
for arg in "$@"; do
	case "$arg" in
		--browser) BROWSER_CHOICE=yes ;;
		--no-browser) BROWSER_CHOICE=no ;;
		--pair) PAIR=yes ;;
		*) echo "unknown option: $arg (options: --pair, --browser, --no-browser)" >&2; exit 2 ;;
	esac
done
if [ -z "$BROWSER_CHOICE" ]; then
	case "${PI_TERM_BROWSER:-}" in
		"") ;;
		yes | 1 | true) BROWSER_CHOICE=yes ;;
		no | 0 | false) BROWSER_CHOICE=no ;;
		*) echo "PI_TERM_BROWSER must be yes or no (got: $PI_TERM_BROWSER)" >&2; exit 2 ;;
	esac
fi

LABEL=com.pi-term.runner
REPO="$(cd "$(dirname "$0")/.." && pwd)"
NODE="$(command -v node)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/pi-term-runner.log"

"$NODE" -e 'const [major] = process.versions.node.split(".").map(Number); process.exit(major >= 24 ? 0 : 1)' \
	|| { echo "node >= 24 required (found $("$NODE" --version))" >&2; exit 1; }
# Pairing waits for the user to approve the code; it refuses a folder that holds a credential already.
if [ -n "$PAIR" ]; then
	PI_TERM_HOME="$HOME/.config/pi-term" "$NODE" "$REPO/runner/main.ts" --pair || exit 1
fi
[ -s "$HOME/.config/pi-term/runner-token" ] || { echo "missing ~/.config/pi-term/runner-token (pair this machine with: $0 --pair, or mint one with: npm run pt -- runner-token mac)" >&2; exit 1; }
# What runner.json says (empty when there is none): the plist names the same machine and Worker the runner would. One
# that is there but unreadable stops the install, as it stops the runner (runner/pair.ts): never a plist that says mac.
if [ -e "$HOME/.config/pi-term/runner.json" ]; then
	"$NODE" -e 'const v = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); process.exit(v !== null && typeof v === "object" && typeof v.id === "string" && /^[a-z0-9][a-z0-9-]{0,62}$/.test(v.id) ? 0 : 1)' "$HOME/.config/pi-term/runner.json" 2>/dev/null \
		|| { echo "$HOME/.config/pi-term/runner.json names no runner id: fix or remove it (and runner-token), then pair again with: $0 --pair" >&2; exit 1; }
fi
paired() {
	"$NODE" -e 'try { const v = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))[process.argv[2]]; if (typeof v === "string") process.stdout.write(v); } catch {}' "$HOME/.config/pi-term/runner.json" "$1"
}
RUNNER="${PI_TERM_RUNNER:-$(paired id)}"
RUNNER="${RUNNER:-mac}"
URL="${PI_TERM_URL:-$(paired url)}"
URL="${URL:-https://pi.soikat.dev}"
# Both go into the plist as they are.
[[ "$RUNNER" =~ ^[a-z0-9][a-z0-9-]*$ ]] || { echo "runner id \"$RUNNER\": use lowercase letters, digits and '-'" >&2; exit 1; }
[[ "$URL" =~ ^https?://[A-Za-z0-9.:-]+(/[A-Za-z0-9._~/-]*)?$ ]] || { echo "PI_TERM_URL \"$URL\" is not a plain http(s) address" >&2; exit 1; }

mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"
ACCESS="$HOME/.config/pi-term/access.jsonc"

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
if [ -d "$HOME/notes" ] && [ ! -L "$HOME/notes" ]; then
	if [ -e "$HOME/workspace" ]; then
		echo "both ~/notes and ~/workspace exist: move what you want to keep into ~/workspace, remove ~/notes, and run this again" >&2
		exit 1
	fi
	stop_runner
	mv "$HOME/notes" "$HOME/workspace"
	echo "moved ~/notes to ~/workspace"
	if [ -e "$ACCESS" ]; then
		cp -p "$ACCESS" "$ACCESS.bak"
		sed -i '' -E -e 's#"~/notes(/|")#"~/workspace\1#g' -e "s#\"$HOME/notes(/|\")#\"$HOME/workspace\\1#g" "$ACCESS"
		echo "updated $ACCESS for ~/workspace (the old one is $ACCESS.bak)"
	fi
fi
if [ -e "$ACCESS" ] && ! grep -q -e '"~/workspace"' -e "\"$HOME/workspace\"" "$ACCESS"; then
	echo "warning: $ACCESS does not grant ~/workspace, so the workspace will not sync on this Mac" >&2
fi

# The folders the agent may use; everything else is denied. Written once, never overwritten.
if [ ! -e "$ACCESS" ]; then
	mkdir -p "$HOME/workspace"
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
	echo "wrote $ACCESS (grants ~/workspace only; edit it to grant more)"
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

# Whether the folders above the browser's, up to the home folder, and any given, are real folders or not there yet.
# Never through a symlink: the runner's sandbox won't open the browser anywhere else (runner/access.ts), and nothing is
# written or deleted where one points.
folders_are_real() {
	local dir
	for dir in "$HOME/.local" "$HOME/.local/share" "$HOME/.local/share/pi-term" "$@"; do
		if [ -L "$dir" ] || { [ -e "$dir" ] && [ ! -d "$dir" ]; }; then
			echo "$dir is a symlink or a file; the screenshot browser goes only in real folders (move it away and run this again)" >&2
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
