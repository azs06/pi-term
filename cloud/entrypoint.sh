#!/bin/sh
# Lays out the cloud machine like the Mac (same home path), grants the agent ~/notes and ~/cloud, and starts the runner.
# The runner runs as root and holds the credentials; commands run as the unprivileged "agent" user.
set -eu
: "${HOME:?HOME must be the Mac's home path}"
: "${PI_TERM_RUNNER_TOKEN:?}"

mkdir -p "$HOME/notes" "$HOME/cloud"
chmod 755 "$HOME"
chown root:agent "$HOME/notes" "$HOME/cloud"
# Group-writable with the group inherited, so files made by either side stay usable by the other.
chmod 2775 "$HOME/notes" "$HOME/cloud"

export PI_TERM_HOME=/var/lib/pi-term
mkdir -p "$PI_TERM_HOME"
chmod 700 "$PI_TERM_HOME"
cat > "$PI_TERM_HOME/access.jsonc" <<'ACCESS'
{
  "folders": [
    { "path": "~/notes", "access": "read-write" },
    { "path": "~/cloud", "access": "read-write" }
  ],
  "shell": "container",
  "shellUser": "agent"
}
ACCESS

umask 002
exec node /opt/pi-term/runner/main.ts
