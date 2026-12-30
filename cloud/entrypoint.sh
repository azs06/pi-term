#!/bin/sh
# Lays out the cloud machine like the Mac (same home path), grants the agent ~/workspace and ~/cloud, and starts the runner.
# The runner runs as root and holds the credentials; commands run as the unprivileged "agent" user.
# When the Worker passes PI_TERM_RUNNER_BUNDLE_URL and PI_TERM_RUNNER_BUNDLE_SHA256, this fetches and verifies the
# Worker's runner bundle into a root-owned directory (readable by "agent" for file-helper.js) so runner releases roll
# out without rebuilding the base image or invalidating disk snapshots. On any failure it logs why, exports
# PI_TERM_RUNNER_FALLBACK, and falls back to the runner baked into /opt/pi-term.
set -eu
: "${HOME:?HOME must be set}"
: "${PI_TERM_RUNNER_TOKEN:?}"

mkdir -p "$HOME/workspace" "$HOME/cloud"
chmod 755 "$HOME"
if [ "$(id -u)" -eq 0 ]; then
	chown root:agent "$HOME/workspace" "$HOME/cloud"
	# Group-writable with the group inherited, so files made by either side stay usable by the other.
	chmod 2775 "$HOME/workspace" "$HOME/cloud"
fi

export PI_TERM_HOME="${PI_TERM_HOME:-/var/lib/pi-term}"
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

sha256_of() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | awk '{print $1}'
	else
		shasum -a 256 "$1" | awk '{print $1}'
	fi
}

BAKED_RUNNER="${PI_TERM_BAKED_RUNNER:-/opt/pi-term}"
# Root-owned, world-readable directory outside chmod-700 PI_TERM_HOME so "agent" can run file-helper.js.
LIVE_RUNNER="${PI_TERM_RUNNER_DIR:-/var/lib/pi-term-runner}"
NODE_BIN="${PI_TERM_NODE:-$(command -v node)}"
RUNNER_ENTRY="$BAKED_RUNNER/runtime.js"

bundle_fallback() {
	reason="$1"
	printf 'cloud runner bundle fallback (%s); using baked-in runner\n' "$reason" >&2
	export PI_TERM_RUNNER_FALLBACK="$reason"
	rm -rf "$LIVE_RUNNER" "${LIVE_RUNNER}.tmp" "$PI_TERM_HOME/runner.tgz" "$PI_TERM_HOME/bundle.err"
}

unset PI_TERM_RUNNER_FALLBACK
if [ -n "${PI_TERM_RUNNER_BUNDLE_URL:-}" ] || [ -n "${PI_TERM_RUNNER_BUNDLE_SHA256:-}" ]; then
	budget_s="${PI_TERM_RUNNER_BUNDLE_TIMEOUT_S:-20}"
	case "$budget_s" in
		''|*[!0-9]*|0) budget_s=20 ;;
	esac
	attempt_cap_s="${PI_TERM_RUNNER_BUNDLE_ATTEMPT_S:-10}"
	case "$attempt_cap_s" in
		''|*[!0-9]*|0) attempt_cap_s=10 ;;
	esac
	if [ -z "${PI_TERM_RUNNER_BUNDLE_URL:-}" ] || [ -z "${PI_TERM_RUNNER_BUNDLE_SHA256:-}" ]; then
		bundle_fallback "missing url or sha256"
	elif ! printf '%s' "$PI_TERM_RUNNER_BUNDLE_SHA256" | grep -Eq '^[0-9a-f]{64}$'; then
		bundle_fallback "invalid sha256"
	else
		tgz="$PI_TERM_HOME/runner.tgz"
		tmp="${LIVE_RUNNER}.tmp"
		err="$PI_TERM_HOME/bundle.err"
		rm -rf "$tgz" "$tmp" "$err" "$LIVE_RUNNER"
		# Retry connection failures, cut-offs, timeouts, and 5xx inside one overall time limit.
		# Never retry 4xx, 3xx (no -L; curl -f allows 3xx so status is checked explicitly), or a wrong hash.
		start_s="$(date +%s)"
		deadline_s=$((start_s + budget_s))
		try=1
		max_tries=4
		delay_s=1
		last_reason=""
		downloaded=0
		while [ "$try" -le "$max_tries" ]; do
			now_s="$(date +%s)"
			rem_s=$((deadline_s - now_s))
			if [ "$rem_s" -le 0 ]; then
				[ -n "$last_reason" ] || last_reason="download timed out after ${budget_s}s"
				break
			fi
			per_try="$rem_s"
			if [ "$per_try" -gt "$attempt_cap_s" ]; then
				per_try="$attempt_cap_s"
			fi
			rm -f "$tgz" "$err"
			rc=0
			http_code=$(curl -sS --fail --max-time "$per_try" --connect-timeout "$per_try" -H "Authorization: Bearer $PI_TERM_RUNNER_TOKEN" -o "$tgz" -w "%{http_code}" "$PI_TERM_RUNNER_BUNDLE_URL" 2>"$err") || rc=$?
			retryable=0
			if [ "$rc" -eq 0 ]; then
				if [ "$http_code" = "200" ]; then
					downloaded=1
					break
				fi
				last_reason="unexpected HTTP $http_code"
				break
			elif [ "$rc" -eq 28 ]; then
				last_reason="download timed out after ${budget_s}s"
				retryable=1
			elif [ -n "$http_code" ] && [ "$http_code" != "000" ] && [ "$http_code" != "200" ]; then
				last_reason="download HTTP $http_code"
				case "$http_code" in
					5??) retryable=1 ;;
					*) retryable=0 ;;
				esac
			else
				last_reason="download failed (curl exit $rc)"
				retryable=1
			fi
			if [ "$retryable" -eq 0 ] || [ "$try" -ge "$max_tries" ]; then
				break
			fi
			now_s="$(date +%s)"
			rem_s=$((deadline_s - now_s))
			if [ "$delay_s" -ge "$rem_s" ]; then
				break
			fi
			sleep "$delay_s"
			try=$((try + 1))
			delay_s=$((delay_s * 2))
		done
		if [ "$downloaded" -ne 1 ]; then
			bundle_fallback "${last_reason:-download failed}"
		else
			actual="$(sha256_of "$tgz" 2>/dev/null || true)"
			if [ "$actual" != "$PI_TERM_RUNNER_BUNDLE_SHA256" ]; then
				bundle_fallback "sha256 mismatch"
			else
				mkdir -p "$tmp"
				if ! tar -xzf "$tgz" -C "$tmp" 2>/dev/null || [ ! -f "$tmp/runtime.js" ]; then
					bundle_fallback "corrupt archive"
				else
					chmod 755 "$tmp"
					find "$tmp" -type d -exec chmod 755 {} +
					find "$tmp" -type f -exec chmod 644 {} +
					mv "$tmp" "$LIVE_RUNNER"
					rm -f "$tgz" "$err"
					RUNNER_ENTRY="$LIVE_RUNNER/runtime.js"
				fi
			fi
		fi
		rm -f "$err"
	fi
fi

# Commands run as "agent", who can write only ~/workspace and ~/cloud, so caches and user installs (npm -g, go install,
# uv tool) go under ~/cloud; the commands inherit these.
tools="$HOME/cloud/.local"
export XDG_CACHE_HOME="$HOME/cloud/.cache" XDG_DATA_HOME="$tools/share" XDG_BIN_HOME="$tools/bin"
export npm_config_cache="$XDG_CACHE_HOME/npm" npm_config_prefix="$tools"
export GOPATH="$HOME/cloud/.go" GOBIN="$tools/bin"
# For commands only (runner/server.ts): the runner is root, and must not run a `git` that "agent" put there.
export PI_TERM_COMMAND_PATH="$tools/bin:/usr/local/go/bin:$PATH"
# Home isn't writable by "agent": agent-browser keeps its daemon socket in /tmp instead.
export AGENT_BROWSER_SOCKET_DIR=/tmp/agent-browser

umask 002
exec "$NODE_BIN" "$RUNNER_ENTRY"
