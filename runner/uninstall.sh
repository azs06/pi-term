#!/bin/bash
set -euo pipefail
if [ "$(uname -s)" = Linux ]; then
	UNIT=pi-term-runner.service
	systemctl --user disable --now "$UNIT" 2>/dev/null || true
	rm -f "$HOME/.config/systemd/user/$UNIT"
	systemctl --user daemon-reload 2>/dev/null || true
	# Lingering stays on: other user services may rely on it (loginctl disable-linger turns it off).
	echo "removed $UNIT"
	exit 0
fi
LABEL=com.pi-term.runner
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
echo "removed $LABEL"
