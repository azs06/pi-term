#!/bin/bash
set -euo pipefail
if [ "$(uname -s)" = Linux ]; then
	UNIT=pi-term-runner.service
	systemctl --user disable --now "$UNIT" 2>/dev/null || true
	rm -f "$HOME/.config/systemd/user/$UNIT"
	systemctl --user daemon-reload 2>/dev/null || true
	# Lingering stays on: other user services may rely on it (loginctl disable-linger turns it off).
	echo "removed $UNIT"
	# pi-term's bwrap and pasta, if install.sh downloaded them. The --sandbox-tools answer stays in ~/.config/pi-term with
	# the runner's other state. Never through a symlink above them; a symlink in their place is removed itself.
	if [ ! -L "$HOME/.local" ] && [ ! -L "$HOME/.local/share" ] && [ ! -L "$HOME/.local/share/pi-term" ] \
		&& { [ -e "$HOME/.local/share/pi-term/sandbox-tools" ] || [ -L "$HOME/.local/share/pi-term/sandbox-tools" ]; }; then
		rm -rf "$HOME/.local/share/pi-term/sandbox-tools"
		rmdir "$HOME/.local/share/pi-term" 2>/dev/null || true
		echo "removed pi-term's sandbox tools"
	fi
	# And the checked copies the runner ran them from, in its state folder: those two names only.
	STAGED="$HOME/.config/pi-term/sandbox/tools"
	if [ -e "$STAGED/bwrap" ] || [ -e "$STAGED/pasta" ] || [ -L "$STAGED/bwrap" ] || [ -L "$STAGED/pasta" ]; then
		rm -f -- "$STAGED/bwrap" "$STAGED/pasta" "$STAGED/pasta.avx2"
		echo "removed the copies the runner ran them from ($STAGED)"
	fi
	# The package install.sh offers where AppArmor restricts user namespaces needs sudo to remove, so it is only named.
	if [ "$(dpkg-query -W -f '${Status}' pi-term-sandbox 2>/dev/null)" = "install ok installed" ]; then
		echo "the pi-term-sandbox package is still installed (bubblewrap, passt, and AppArmor profiles for them); to remove it: sudo apt remove pi-term-sandbox"
	fi
	exit 0
fi
LABEL=com.pi-term.runner
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
# The screenshot browser install.sh downloaded (~200 MB). Its answer stays in ~/.config/pi-term with the runner's other
# state, so installing again brings the browser back. Never through a symlink above it (install.sh puts it only in real
# folders); a symlink in its place is removed itself.
if [ ! -L "$HOME/.local" ] && [ ! -L "$HOME/.local/share" ] && [ ! -L "$HOME/.local/share/pi-term" ]; then
	rm -rf "$HOME/.local/share/pi-term/browser"
	rmdir "$HOME/.local/share/pi-term" 2>/dev/null || true
fi
echo "removed $LABEL"
