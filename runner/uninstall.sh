#!/bin/bash
set -euo pipefail
LABEL=com.pi-term.runner
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
# The screenshot browser install.sh downloaded (~200 MB). Its answer stays in ~/.config/pi-term with the runner's other
# state, so installing again brings the browser back.
rm -rf "$HOME/.local/share/pi-term/browser"
rmdir "$HOME/.local/share/pi-term" 2>/dev/null || true
echo "removed $LABEL"
