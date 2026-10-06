# The cloud machine: pi-term's own runner, connecting back to the Worker as runner "cloud" when the Mac is asleep.
# Built by `wrangler deploy` with the repo root as context (see wrangler.jsonc).
FROM node:24-bookworm-slim

RUN apt-get update \
	&& apt-get install -y --no-install-recommends git ca-certificates \
	&& rm -rf /var/lib/apt/lists/* \
	&& groupadd --system agent \
	&& useradd --system --gid agent --no-create-home --shell /bin/bash agent \
	# Repos may be created by the runner (root) and used by commands (agent).
	&& git config --system safe.directory '*'

WORKDIR /opt/pi-term
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY runner ./runner
COPY src/runner ./src/runner
COPY cloud/entrypoint.sh /usr/local/bin/pi-term-entrypoint

ENTRYPOINT ["/usr/local/bin/pi-term-entrypoint"]
