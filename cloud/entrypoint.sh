#!/bin/sh
# Lays out the cloud machine like the Mac (same home path), grants the agent ~/workspace and ~/cloud, and starts the runner.
# The runner runs as root and holds the credentials; commands run as the unprivileged "agent" user.
set -eu
: "${HOME:?HOME must be the Mac's home path}"
: "${PI_TERM_RUNNER_TOKEN:?}"

mkdir -p "$HOME/workspace" "$HOME/cloud"
chmod 755 "$HOME"
chown root:agent "$HOME/workspace" "$HOME/cloud"
# Group-writable with the group inherited, so files made by either side stay usable by the other.
chmod 2775 "$HOME/workspace" "$HOME/cloud"

export PI_TERM_HOME=/var/lib/pi-term
mkdir -p "$PI_TERM_HOME"
chmod 700 "$PI_TERM_HOME"
cat > "$PI_TERM_HOME/access.jsonc" <<'ACCESS'
{
  "folders": [
    { "path": "~/workspace", "access": "read-write" },
    { "path": "~/cloud", "access": "read-write" }
  ],
  "shell": "container",
  "shellUser": "agent"
}
ACCESS

# Commands run as "agent", who can write only ~/workspace and ~/cloud, so caches and user installs (npm -g, go install,
# uv tool) go under ~/cloud; the commands inherit these.
tools="$HOME/cloud/.local"
export XDG_CACHE_HOME="$HOME/cloud/.cache" XDG_DATA_HOME="$tools/share" XDG_BIN_HOME="$tools/bin"
export npm_config_cache="$XDG_CACHE_HOME/npm" npm_config_prefix="$tools"
export GOPATH="$HOME/cloud/.go" GOBIN="$tools/bin"
export PATH="$tools/bin:/usr/local/go/bin:$PATH"
# Home isn't writable by "agent": agent-browser keeps its daemon socket in /tmp instead.
export AGENT_BROWSER_SOCKET_DIR=/tmp/agent-browser

umask 002
exec node /opt/pi-term/runner/main.ts
