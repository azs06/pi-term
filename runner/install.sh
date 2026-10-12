#!/bin/bash
# Installs the pi-term runner as a launchd agent: starts at login, restarts if it crashes.
# Re-run after moving the repo or switching Node versions (the plist pins both paths).
set -euo pipefail

LABEL=com.pi-term.runner
REPO="$(cd "$(dirname "$0")/.." && pwd)"
NODE="$(command -v node)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/pi-term-runner.log"

[ -s "$HOME/.config/pi-term/runner-token" ] || { echo "missing ~/.config/pi-term/runner-token (mint one with: npm run pt -- runner-token mac)" >&2; exit 1; }
"$NODE" -e 'const [major] = process.versions.node.split(".").map(Number); process.exit(major >= 24 ? 0 : 1)' \
	|| { echo "node >= 24 required (found $("$NODE" --version))" >&2; exit 1; }

mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"

# The folders the agent may use; everything else is denied. Written once, never overwritten.
ACCESS="$HOME/.config/pi-term/access.jsonc"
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
		<key>PI_TERM_URL</key><string>${PI_TERM_URL:-https://pi-term.atik-aiub.workers.dev}</string>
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

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "installed $LABEL (logs: $LOG)"
