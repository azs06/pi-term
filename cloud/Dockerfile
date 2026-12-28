# The cloud machine: pi-term's own runner, connecting back to the Worker as runner "cloud" when the Mac is asleep.
# Built with the repo root as context and pushed to Cloudflare's registry by `npm run image` (scripts/runner-image.ts),
# which writes its digest into wrangler.jsonc.
# One image for any project: native builds, Node, Python, Go, and the usual command-line tools. Heavy layers that
# rarely change come first, so a change to the runner rebuilds only the last few.
FROM node:24-bookworm-slim

RUN apt-get update \
	&& apt-get install -y --no-install-recommends \
		git ca-certificates curl \
		build-essential pkg-config libssl-dev \
		python3 python3-venv \
		jq ripgrep fd-find unzip zip less procps \
	&& rm -rf /var/lib/apt/lists/* \
	# Debian names fd "fdfind".
	&& ln -s /usr/bin/fdfind /usr/local/bin/fd \
	&& groupadd --system agent \
	&& useradd --system --gid agent --no-create-home --shell /bin/bash agent \
	# Repos may be created by the runner (root) and used by commands (agent).
	&& git config --system safe.directory '*'

# Go, checked against go.dev's published checksums.
ARG TARGETARCH
ARG GO_VERSION=1.27.2
RUN case "${TARGETARCH:-amd64}" in \
		amd64) sum=ecbadb99091a3f46e31f5f934b068b1864eafa7995211b39eaddf76996045fe5 ;; \
		arm64) sum=94f3e30b8e374bc285e7dadc11e0865726b9bc6e85b841ccceaabc0214c6b7c8 ;; \
		*) echo "no Go checksum for ${TARGETARCH}" >&2; exit 1 ;; \
	esac \
	&& curl -fsSL -o /tmp/go.tgz "https://go.dev/dl/go${GO_VERSION}.linux-${TARGETARCH:-amd64}.tar.gz" \
	&& echo "${sum}  /tmp/go.tgz" | sha256sum -c - \
	&& tar -C /usr/local -xzf /tmp/go.tgz \
	&& rm /tmp/go.tgz

# Headless Chromium, for the screenshot tool and for Playwright scripts (playwright-core with executablePath
# /usr/bin/chromium; no browser download). Fonts so text, emoji and Bengali render instead of boxes (CJK fonts would add 90 MB).
# ffmpeg, for the watch_video tool (src/video.ts), adds about 200 MB.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN apt-get update \
	&& apt-get install -y --no-install-recommends chromium ffmpeg fonts-dejavu-core fonts-liberation fonts-noto-color-emoji fonts-lohit-beng-bengali \
	&& rm -rf /var/lib/apt/lists/*

# agent-browser, the browser CLI the agent's skill uses (vercel-labs/agent-browser): its npm package carries the native
# binary for each platform, so nothing is downloaded; it drives the Chromium above (AGENT_BROWSER_EXECUTABLE_PATH below).
ARG AGENT_BROWSER_VERSION=0.39.1
RUN npm install -g "agent-browser@${AGENT_BROWSER_VERSION}" && npm cache clean --force && agent-browser --version
ENV AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium

# uv, for Python projects and tools.
COPY --from=ghcr.io/astral-sh/uv:0.12.18 /uv /uvx /usr/local/bin/

WORKDIR /opt/pi-term
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY runner ./runner
COPY src/runner ./src/runner
COPY cloud/entrypoint.sh /usr/local/bin/pi-term-entrypoint

ENTRYPOINT ["/usr/local/bin/pi-term-entrypoint"]
