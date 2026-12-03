#!/bin/bash
# Builds pi-term's bundled sandbox tools: static bwrap and pasta for x86_64 and aarch64, from the source tarballs
# runner/sandbox-tools.json pins (each checked by sha256 first), in the Alpine image it pins by digest with the package
# versions it pins, through docker buildx for both architectures (QEMU runs the other one). The binaries are stripped and
# built with SOURCE_DATE_EPOCH at fixed paths, so the same inputs give the same bytes. The release workflow
# (.github/workflows/sandbox-tools.yml) runs this script, so a local run reproduces what it publishes.
#
#   scripts/build-sandbox-tools.sh [--out DIR] [--check | --update] [--no-cache]
#   --out DIR     where to put them (default .sandbox-tools): DIR/assets/<tool>-<arch>, the release's file names
#   --check       fail unless every binary's sha256 is the manifest's (the workflow uses this)
#   --update      write the binaries' sha256 into the manifest (after changing a pin)
#   --no-cache    build from scratch, not from buildx's cache (to see that a rebuild gives the same bytes)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/.sandbox-tools"
MODE=""
CACHE=()
while [ "$#" -gt 0 ]; do
	case "$1" in
		--out) OUT="$2"; shift ;;
		--check | --update) MODE="${1#--}" ;;
		--no-cache) CACHE=(--no-cache) ;;
		*) echo "unknown option: $1 (options: --out DIR, --check, --update, --no-cache)" >&2; exit 2 ;;
	esac
	shift
done

manifest() { node "$ROOT/scripts/sandbox-tools-manifest.ts" "$@"; }
sha256() {
	if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

mkdir -p "$OUT/sources" "$OUT/assets"
OUT="$(cd "$OUT" && pwd)"
# The sources, downloaded once and checked every time.
for pair in bwrap:bubblewrap pasta:passt; do
	tool="${pair%%:*}"
	file="$OUT/sources/${pair#*:}.tar.xz"
	url="$(manifest get "tools.$tool.source.url")"
	want="$(manifest get "tools.$tool.source.sha256")"
	if [ ! -f "$file" ] || [ "$(sha256 "$file")" != "$want" ]; then
		echo "downloading $url"
		curl -fsSL --retry 3 -o "$file.part" "$url"
		mv "$file.part" "$file"
	fi
	got="$(sha256 "$file")"
	[ "$got" = "$want" ] || { echo "$url: sha256 $got, but runner/sandbox-tools.json pins $want" >&2; exit 1; }
done
cp "$ROOT/scripts/sandbox-tools/Dockerfile" "$OUT/sources/Dockerfile"

rm -rf "$OUT/build"
docker buildx build ${CACHE[@]+"${CACHE[@]}"} \
	--platform linux/amd64,linux/arm64 \
	--build-arg "BUILDER_IMAGE=$(manifest get build.image)" \
	--build-arg "APK_PACKAGES=$(manifest get build.packages | tr '\n' ' ')" \
	--build-arg "SOURCE_DATE_EPOCH=$(manifest get build.sourceDateEpoch)" \
	--build-arg "PASTA_VERSION=$(manifest get tools.pasta.upstream)" \
	--output "type=local,dest=$OUT/build" \
	"$OUT/sources"

for pair in linux_amd64:x86_64 linux_arm64:aarch64; do
	for tool in bwrap pasta; do
		cp "$OUT/build/${pair%%:*}/$tool" "$OUT/assets/$tool-${pair#*:}"
		chmod 0755 "$OUT/assets/$tool-${pair#*:}"
	done
done
for file in "$OUT"/assets/bwrap-* "$OUT"/assets/pasta-*; do
	echo "$(sha256 "$file")  $(basename "$file")"
done
case "$MODE" in
	check) manifest check "$OUT/assets" tools ;;
	update) manifest update "$OUT/assets" tools ;;
esac
