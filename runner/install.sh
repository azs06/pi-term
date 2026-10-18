#!/bin/bash
# Installs the pi-term runner as a service that starts at login and restarts if it crashes: a launchd agent on
# macOS, a systemd user unit on Linux. Re-run after moving the repo or switching Node versions (both pin the paths).
#   ./runner/install.sh [name]   the runner id (default PI_TERM_RUNNER, else "mac"; required on Linux)
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
NODE="$(command -v node)"
OS="$(uname -s)"
URL="${PI_TERM_URL:-https://pi.soikat.dev}"

if [ "$OS" = Darwin ]; then
	RUNNER="${1:-${PI_TERM_RUNNER:-mac}}"
elif [ "$OS" != Linux ]; then
	echo "the runner installs on macOS and Linux only (this is $OS)" >&2
	exit 1
else
	# No "mac" default here: a second machine connecting as "mac" would evict the Mac's runner.
	RUNNER="${1:-${PI_TERM_RUNNER:-}}"
	[ -n "$RUNNER" ] || { echo "usage: $0 <name>, or set PI_TERM_RUNNER: this machine's runner id (mint its credential here with: npm run pt -- runner-token <name>)" >&2; exit 1; }
	[[ "$RUNNER" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "runner name \"$RUNNER\": use letters, digits, '.', '_' or '-'" >&2; exit 1; }
fi

[ -s "$HOME/.config/pi-term/runner-token" ] || { echo "missing ~/.config/pi-term/runner-token (mint one with: npm run pt -- runner-token $RUNNER)" >&2; exit 1; }
"$NODE" -e 'const [major] = process.versions.node.split(".").map(Number); process.exit(major >= 24 ? 0 : 1)' \
	|| { echo "node >= 24 required (found $("$NODE" --version))" >&2; exit 1; }

ACCESS="$HOME/.config/pi-term/access.jsonc"

if [ "$OS" = Darwin ]; then
	LABEL=com.pi-term.runner
	PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
	LOG="$HOME/Library/Logs/pi-term-runner.log"
	mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"
else
	UNIT=pi-term-runner.service
	UNIT_FILE="$HOME/.config/systemd/user/$UNIT"
	systemctl --user show-environment >/dev/null 2>&1 \
		|| { echo "no systemd user session (systemctl --user fails); log in through a normal session or ssh, not su/sudo" >&2; exit 1; }
	mkdir -p "$(dirname "$UNIT_FILE")"
fi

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
if [ ! -e "$ACCESS" ]; then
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
	echo "wrote $ACCESS (grants ~/workspace only; edit it to grant more)"
fi

if [ "$OS" != Darwin ]; then
	# Shell and file tools run under bubblewrap; without it they fail (never unconfined). Same namespaces the runner asks for.
	BWRAP="$(command -v bwrap || true)"
	[ -n "$BWRAP" ] || [ ! -x /usr/bin/bwrap ] || BWRAP=/usr/bin/bwrap
	if [ -z "$BWRAP" ]; then
		echo "warning: bubblewrap is not installed, so shell and file tools will fail on this machine." >&2
		echo "  install it (sudo apt install bubblewrap, or sudo dnf install bubblewrap) and run this again" >&2
	elif ! PROBE="$("$BWRAP" --ro-bind / / --proc /proc --dev /dev --unshare-user-try --unshare-pid --unshare-ipc \
		--unshare-uts --unshare-cgroup-try --unshare-net --die-with-parent --new-session true 2>&1)"; then
		echo "warning: bubblewrap cannot create a sandbox, so shell and file tools will fail on this machine:" >&2
		echo "  $PROBE" >&2
		if [ "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ]; then
			# Ubuntu 23.10+: AppArmor lets only profiled programs create user namespaces.
			SHIPPED=/usr/share/apparmor/extra-profiles/bwrap-userns-restrict
			if [ -f "$SHIPPED" ]; then
				cat >&2 <<APPARMOR
  AppArmor blocks unprivileged user namespaces (Ubuntu 23.10+). Load the profile Ubuntu ships, which allows bwrap's
  namespace and confines what runs in it:
    sudo cp $SHIPPED /etc/apparmor.d/ && sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict
  then run this again.
APPARMOR
			else
				cat >&2 <<APPARMOR
  AppArmor blocks unprivileged user namespaces (Ubuntu 23.10+). An unconfined profile for bwrap allows them, but lets
  any program create user namespaces through bwrap, weakening the restriction system-wide (close to the sysctl):
    printf 'abi <abi/4.0>,\ninclude <tunables/global>\nprofile bwrap $BWRAP flags=(unconfined) {\n  userns,\n}\n' | sudo tee /etc/apparmor.d/bwrap
    sudo apparmor_parser -r /etc/apparmor.d/bwrap
  (or sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0), then run this again.
APPARMOR
			fi
		else
			echo "  check that user namespaces are enabled (sysctl user.max_user_namespaces, kernel.unprivileged_userns_clone)" >&2
		fi
	fi
	# Each command gets its own network namespace; pasta (from passt) connects it to the internet. Without it, commands
	# still run, with no network.
	PASTA="$(command -v pasta || true)"
	[ -n "$PASTA" ] || [ ! -x /usr/bin/pasta ] || PASTA=/usr/bin/pasta
	if [ -z "$PASTA" ]; then
		echo "warning: passt is not installed, so the agent's commands will have no network on this machine." >&2
		echo "  install it (sudo apt install passt, or sudo dnf install passt) and run this again" >&2
	else
		# When pasta fails to set up the namespace, the child it started stays behind, holding its output: write to a
		# file rather than a pipe, in a session of its own that is killed afterwards.
		PROBE_OUT="$(mktemp)"
		setsid "$PASTA" --config-net --foreground --quiet --log-file /dev/null -t none -u none -T none -U none -- true >"$PROBE_OUT" 2>&1 &
		PROBE_PID=$!
		PROBE_STATUS=0
		wait "$PROBE_PID" || PROBE_STATUS=$?
		kill -KILL -- "-$PROBE_PID" 2>/dev/null || true
		PROBE="$(grep -v 'to syslog$' "$PROBE_OUT" | tail -1 || true)"
		rm -f "$PROBE_OUT"
	fi
	if [ -n "$PASTA" ] && [ "$PROBE_STATUS" != 0 ]; then
		echo "warning: pasta cannot create a network namespace, so the agent's commands will have no network on this machine:" >&2
		echo "  $PROBE" >&2
		if [ "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ]; then
			# Ubuntu 24.04's passt package profiles /usr/bin/passt only, not pasta.
			cat >&2 <<APPARMOR
  AppArmor blocks unprivileged user namespaces (Ubuntu 23.10+) and this pasta has no profile allowing one. Give it
  one (it lets any program pasta runs create user namespaces, like Ubuntu's own podman profile):
    printf 'abi <abi/4.0>,\ninclude <tunables/global>\nprofile pasta $PASTA flags=(unconfined) {\n  userns,\n}\n' | sudo tee /etc/apparmor.d/pasta
    sudo apparmor_parser -r /etc/apparmor.d/pasta
  then run this again.
APPARMOR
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
# A user unit starts with systemd's PATH; tool commands need the user's (git, node, ...).
Environment=$(quoted "PATH=$PATH")
Environment=$(quoted "HOME=$HOME")
Environment=$(quoted "PI_TERM_URL=$URL")
Environment=$(quoted "PI_TERM_RUNNER=$RUNNER")
# Restart after crashes, but not after a clean exit (another runner already holds the lock).
Restart=on-failure
RestartSec=10
# 78 (EX_CONFIG): the runner has no name; restarting cannot fix that.
RestartPreventExitStatus=78

[Install]
WantedBy=default.target
UNIT
	systemctl --user daemon-reload
	systemctl --user enable "$UNIT"
	systemctl --user restart "$UNIT"
	echo "installed $UNIT as runner \"$RUNNER\" (logs: journalctl --user -u pi-term-runner)"
	# Without lingering, systemd stops user services at logout and starts them only at the next login.
	if loginctl enable-linger "${USER:-$(id -un)}" 2>/dev/null; then
		echo "enabled lingering, so the runner keeps running after you log out and starts at boot"
	else
		echo "warning: could not enable lingering, so the runner stops when you log out; run: sudo loginctl enable-linger ${USER:-$(id -un)}" >&2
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
