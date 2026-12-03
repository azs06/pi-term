# Static bwrap and pasta for the Linux runner's bundled sandbox tools, built by scripts/build-sandbox-tools.sh (which
# also runs in .github/workflows/sandbox-tools.yml). Everything it uses is pinned there, from runner/sandbox-tools.json:
# the Alpine image by digest, the packages by version, and the source tarballs, checked by sha256 before they get here.
# The binaries are musl, static, and stripped, built at fixed paths with SOURCE_DATE_EPOCH, so two builds give the same
# bytes. No `# syntax=` line: that would pull an unpinned frontend image.
ARG BUILDER_IMAGE
FROM ${BUILDER_IMAGE} AS build
ARG APK_PACKAGES
# The packages are pinned by version: Alpine drops a version from its index when it updates one, and then this fails
# instead of building with something else (bump the pins, rebuild, and update the manifest's hashes).
RUN apk add --no-cache ${APK_PACKAGES}
ARG SOURCE_DATE_EPOCH
ARG PASTA_VERSION
ENV SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH} LC_ALL=C TZ=UTC
COPY bubblewrap.tar.xz passt.tar.xz /build/
WORKDIR /build
RUN set -eu; \
	mkdir bubblewrap passt /out; \
	tar -xJf bubblewrap.tar.xz -C bubblewrap --strip-components=1; \
	tar -xJf passt.tar.xz -C passt --strip-components=1; \
	cd /build/bubblewrap; \
	meson setup _build --buildtype=release --prefer-static -Ddefault_library=static -Db_pie=true -Dc_link_args=-static-pie \
		-Dselinux=disabled -Dman=disabled -Dtests=false -Dbash_completion=disabled -Dzsh_completion=disabled; \
	meson compile -C _build bwrap; \
	strip --strip-all -o /out/bwrap _build/bwrap; \
	cd /build/passt; \
	# pasta is passt under another name (it looks at its own name): the one binary, kept as pasta. No AVX2 build: on
	# x86_64 pasta tries <itself>.avx2 first and runs on without it.
	make passt VERSION="${PASTA_VERSION}" CPPFLAGS=-DGLIBC_NO_STATIC_NSS CFLAGS=-static-pie; \
	strip --strip-all -o /out/pasta passt; \
	for bin in /out/bwrap /out/pasta; do \
		if readelf -l "$bin" | grep -q INTERP || readelf -d "$bin" | grep -q NEEDED; then echo "$bin is not static" >&2; exit 1; fi; \
		chmod 0755 "$bin"; \
	done

FROM scratch
COPY --from=build /out/ /
