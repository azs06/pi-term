#!/bin/bash
# Builds pi-term-sandbox_<version>_all.deb (packaging/pi-term-sandbox): Depends: bubblewrap, passt, and the AppArmor
# profiles its postinst puts in /etc/apparmor.d where AppArmor restricts user namespaces. dpkg-deb runs in the Debian
# image runner/sandbox-tools.json pins by digest, with SOURCE_DATE_EPOCH, root:root and fixed modes, so the same files
# give the same bytes. The release workflow (.github/workflows/sandbox-tools.yml) runs this script too.
#
#   scripts/build-deb.sh [--out DIR] [--check | --update]
#   --out DIR    where to put it (default .sandbox-tools): DIR/assets/pi-term-sandbox_<version>_all.deb
#   --check      fail unless its sha256 is the manifest's
#   --update     write its sha256 into the manifest
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/.sandbox-tools"
MODE=""
while [ "$#" -gt 0 ]; do
	case "$1" in
		--out) OUT="$2"; shift ;;
		--check | --update) MODE="${1#--}" ;;
		*) echo "unknown option: $1 (options: --out DIR, --check, --update)" >&2; exit 2 ;;
	esac
	shift
done

manifest() { node "$ROOT/scripts/sandbox-tools-manifest.ts" "$@"; }
mkdir -p "$OUT/assets"
OUT="$(cd "$OUT" && pwd)"
FILE="$(manifest get deb.file)"

# One platform whatever the host's, so the build runs the same dpkg-deb everywhere.
docker run --rm --platform linux/amd64 --network none \
	-e "SOURCE_DATE_EPOCH=$(manifest get build.sourceDateEpoch)" \
	-e "VERSION=$(manifest get deb.version)" \
	-e "FILE=$FILE" \
	-e "OWNER=$(id -u):$(id -g)" \
	-v "$ROOT/packaging/pi-term-sandbox:/src:ro" \
	-v "$OUT/assets:/out" \
	"$(manifest get deb.image)" \
	bash -euo pipefail -c '
		root=/tmp/pkg
		mkdir -p "$root/DEBIAN" "$root/usr/share/pi-term-sandbox/apparmor" "$root/usr/share/doc/pi-term-sandbox"
		install -m 0644 /src/apparmor/pi-term-sandbox-bwrap /src/apparmor/pi-term-sandbox-pasta "$root/usr/share/pi-term-sandbox/apparmor/"
		install -m 0644 /src/copyright "$root/usr/share/doc/pi-term-sandbox/copyright"
		install -m 0755 /src/postinst /src/postrm "$root/DEBIAN/"
		(cd "$root" && find usr -type f | LC_ALL=C sort | xargs md5sum) > "$root/DEBIAN/md5sums"
		size="$(du -sk --apparent-size "$root/usr" | cut -f1)"
		sed -e "s/@VERSION@/$VERSION/" -e "s/@SIZE@/$size/" /src/control > "$root/DEBIAN/control"
		chmod 0644 "$root/DEBIAN/control" "$root/DEBIAN/md5sums"
		find "$root" -type d -exec chmod 0755 {} +
		find "$root" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +
		dpkg-deb --root-owner-group --threads-max=1 -Zxz -z9 --build "$root" "/out/$FILE" >/dev/null
		chown "$OWNER" "/out/$FILE"
	'
echo "$(if command -v sha256sum >/dev/null; then sha256sum "$OUT/assets/$FILE"; else shasum -a 256 "$OUT/assets/$FILE"; fi | cut -d' ' -f1)  $FILE"
case "$MODE" in
	check) manifest check "$OUT/assets" deb ;;
	update) manifest update "$OUT/assets" deb ;;
esac
