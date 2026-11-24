#!/bin/bash
# Installs the pi-term runner as a launchd agent: starts at login, restarts if it crashes.
# Re-run after moving the repo or switching Node versions (the plist pins both paths).
#
# Optional: a headless browser for the agent's screenshot tool (Google's chrome-headless-shell, about 105 MB), kept in
# ~/.local/share/pi-term/browser. The first run asks; the answer is kept in ~/.config/pi-term/screenshot-browser and
# not asked again. With "yes", every re-run updates it to the current stable version and removes older ones.
#   --browser       install or update it, and remember that
#   --no-browser    remove it, and remember that
#   PI_TERM_BROWSER=yes|no does the same as the flags (a flag wins). With no terminal to ask (a script, CI) and no
#   answer kept, the browser is skipped and not remembered, so a later run in a terminal still asks.
set -euo pipefail

BROWSER_CHOICE=""
for arg in "$@"; do
	case "$arg" in
		--browser) BROWSER_CHOICE=yes ;;
		--no-browser) BROWSER_CHOICE=no ;;
		*) echo "unknown option: $arg (options: --browser, --no-browser)" >&2; exit 2 ;;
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

[ -s "$HOME/.config/pi-term/runner-token" ] || { echo "missing ~/.config/pi-term/runner-token (mint one with: npm run pt -- runner-token mac)" >&2; exit 1; }
"$NODE" -e 'const [major] = process.versions.node.split(".").map(Number); process.exit(major >= 24 ? 0 : 1)' \
	|| { echo "node >= 24 required (found $("$NODE" --version))" >&2; exit 1; }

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
# Pinned, so a new release of the installer can't change what this does unseen (it needs Node >= 22.12; we require 24).
BROWSER_INSTALLER="@puppeteer/browsers@3.2.7"

# Downloads the current stable chrome-headless-shell (a no-op when it is already there), points `current` at it, and
# removes older versions. Returns non-zero on any failure, leaving the previous version and `current` in place.
install_browser() {
	local out exe dir root rel keep old
	mkdir -p "$BROWSER_DIR" || return 1
	echo "downloading chrome-headless-shell (stable) into $BROWSER_DIR ..."
	# The installer prints "<browser>@<version> <path to the binary>" last; the path is taken from it rather than built
	# from folder names, which differ by version and by chip (mac_arm-<v>/…-mac-arm64 or mac-<v>/…-mac-x64).
	out="$(npm_config_update_notifier=false npx --yes "$BROWSER_INSTALLER" install chrome-headless-shell@stable --path "$BROWSER_DIR")" || return 1
	exe="${out##*$'\n'}"
	exe="${exe#* }"
	[ "$(basename "$exe")" = chrome-headless-shell ] && [ -x "$exe" ] || { echo "the installer gave no browser: $out" >&2; return 1; }
	dir="$(cd "$(dirname "$exe")" && pwd -P)" || return 1
	root="$(cd "$BROWSER_DIR" && pwd -P)" || return 1
	rel="${dir#"$root"/}"
	case "$rel" in chrome-headless-shell/*/*) ;; *) echo "the browser is not where expected: $dir" >&2; return 1 ;; esac
	# A relative link, so it still points right if the home folder is renamed; to the folder, so the binary finds the
	# files next to it.
	ln -sfn "$rel" "$BROWSER_DIR/current" || return 1
	keep="${rel#chrome-headless-shell/}"
	keep="${keep%%/*}"
	for old in "$root"/chrome-headless-shell/*; do
		[ -e "$old" ] && [ "$(basename "$old")" != "$keep" ] && { rm -rf "$old" || return 1; }
	done
	echo "screenshot browser ready: $keep"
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
		if [ -e "$BROWSER_DIR" ]; then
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
		<key>PI_TERM_URL</key><string>${PI_TERM_URL:-https://pi.soikat.dev}</string>
		<key>PI_TERM_RUNNER</key><string>${PI_TERM_RUNNER:-mac}</string>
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
