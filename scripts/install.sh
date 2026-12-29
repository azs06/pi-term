#!/bin/sh
# Installs pt for you alone, without sudo. From this release's own address:
#
#   curl -fsSL <address>/install.sh | sh
#   wget -qO- <address>/install.sh | sh                        without curl
#   curl -fsSL <address>/install.sh | sh -s -- --downgrade     over a newer version
#
# It goes into ~/.local/share/pi-term/versions, with ~/.local/bin/pt to start it. It changes no dotfile, signs in
# nowhere and starts nothing. Stopped at any point, or run twice at once, it can be run again.
#
# scripts/release-sign.ts fills in the version, where its archives are and their sha256 (scripts/install-template.ts).
# All of it is between { and }, which sh reads to the end before it runs any: a download that was cut off runs nothing.
# shellcheck disable=SC2016,SC2088 # '$HOME', '~' and '${...}' are for the user, their shell and Node to read.
{

fail() {
	printf 'Not installed: %s\n' "$1" >&2
	exit 1
}

settings() {
	version='@VERSION@'
	url='@URL@'
	case "$platform" in
		darwin-arm64) sum='@SHA256_DARWIN_ARM64@' ;;
		linux-arm64) sum='@SHA256_LINUX_ARM64@' ;;
		linux-x64) sum='@SHA256_LINUX_X64@' ;;
	esac
	case "$version" in @*) fail 'this is the template. Run the install.sh of a release' ;; esac
}

# Which archive this machine needs, or why there is none for it.
find_platform() {
	case "$(uname -s)" in
		Darwin)
			# Asked of the chip: a shell under Rosetta says x86_64 on Apple silicon too.
			[ "$(PATH="$PATH:/usr/sbin" sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ] || fail 'it needs a Mac with Apple silicon; this one has an Intel chip'
			platform=darwin-arm64
			;;
		Linux)
			case "$(uname -m)" in
				x86_64 | amd64) platform=linux-x64 loader=/lib64/ld-linux-x86-64.so.2 ;;
				aarch64 | arm64) platform=linux-arm64 loader=/lib/ld-linux-aarch64.so.1 ;;
				*) fail "there is none for this processor ($(uname -m)), only for x64 and arm64" ;;
			esac
			# As runner/platform.ts tells them apart. WSL 2's kernel is "microsoft-standard-WSL2".
			if grep -q -e '-Microsoft' /proc/version 2>/dev/null && ! grep -qi WSL2 /proc/version; then
				fail 'this is WSL 1. Convert it to WSL 2, in Windows: wsl.exe --set-version <distro> 2'
			fi
			case "$(ldd --version 2>&1)" in *musl*) loader= ;; esac
			if [ -z "$loader" ] || [ ! -e "$loader" ]; then fail 'it needs a Linux with 64-bit glibc, which this one lacks (Alpine has musl)'; fi
			;;
		*) fail "it is for macOS and Linux, not $(uname -s)" ;;
	esac
}

has() {
	command -v "$1" >/dev/null 2>&1
}

check_tools() {
	has curl || has wget || fail 'it needs curl or wget: install one of them'
	has sha256sum || has shasum || fail 'it needs sha256sum or shasum: install one of them'
	for tool in tar gzip; do
		has "$tool" || fail "it needs $tool: install it"
	done
}

# As cli/service.ts dataProblem has it: a symlink on the way could be the agent's to replace.
make_folders() {
	umask 022
	for folder in .local .local/share .local/share/pi-term .local/share/pi-term/versions .local/bin; do
		if [ -L "$HOME/$folder" ] || { [ -e "$HOME/$folder" ] && [ ! -d "$HOME/$folder" ]; }; then
			fail "$HOME/$folder is a symlink or a file; pt needs a folder there"
		fi
		mkdir -p "$HOME/$folder" || fail "it could not make $HOME/$folder"
	done
	# The runner runs what is in there, so nobody else may write to it.
	chmod go-w "$data" "$data/versions" || fail "$data is not yours"
	[ -w "$HOME/.local/bin" ] || fail "you can't write in $HOME/.local/bin. Was it made with sudo?"
	if [ -e "$data/current" ] && [ ! -L "$data/current" ]; then fail "$data/current is no symlink: move it away, and run this again"; fi
	quoted=$(printf '%s' "$data/current/pt" | LC_ALL=C sed "s/'/'\\\\''/g")
	begins="exec '$quoted' \"\$@\""
	starts="#!/bin/sh
# Starts the pt that is installed. Written by its install.sh.
$begins"
	if [ -L "$launcher" ] || { [ -e "$launcher" ] && ! is_ours; }; then
		fail "$launcher is another program, or was changed: move it away, and run this again"
	fi
}

# Whether the launcher that is there starts pt, and has no line of anybody else's.
is_ours() {
	[ -f "$launcher" ] && [ -r "$launcher" ] && LC_ALL=C grep -qxF -e "$begins" "$launcher" && ! LC_ALL=C grep -qvxF -e "$starts" "$launcher"
}

clean_up() {
	[ -z "$child" ] || kill "$child" 2>/dev/null
	rm -rf "$stage"
}

make_stage() {
	child=
	stage="$data/.staging.$$"
	# What killed runs left. One that still runs keeps its own.
	for old in "$data"/.staging.*; do
		if [ "$old" = "$stage" ] || ! kill -0 "${old##*.}" 2>/dev/null; then rm -rf "$old"; fi
	done
	trap clean_up EXIT
	trap 'exit 129' HUP
	trap 'exit 130' INT
	trap 'exit 143' TERM
	mkdir "$stage" || fail "it could not make $stage"
}

download() {
	printf 'Downloading pt %s for %s\n' "$version" "$platform"
	# In the background: a shell takes a signal only once the program it waits for in front has ended.
	# No --retry: with it, the curl of macOS 26 says it did well when it could not connect.
	if has curl; then
		curl -fsSL --connect-timeout 30 --speed-limit 1 --speed-time 60 -o "$stage/$1" "$url/$1" &
	else
		# Without -q, which hides errors too. What it says when all is well is kept back.
		wget -nv -T 60 -t 3 -O "$stage/$1" "$url/$1" 2>"$stage/said" &
	fi
	child=$!
	wait "$child" || {
		[ ! -e "$stage/said" ] || cat "$stage/said" >&2
		fail "it could not download $url/$1"
	}
	child=
	if has sha256sum; then actual=$(sha256sum <"$stage/$1"); else actual=$(shasum -a 256 <"$stage/$1"); fi
	[ "${actual%% *}" = "$sum" ] || fail "$url/$1 is not the file of this release (sha256 ${actual%% *}, expected $sum)"
}

# Puts the staged pt in place, each step by one rename. Prints "new" when `current` leads elsewhere than before.
PLACE='
const fs = require("node:fs");
const { join, basename } = require("node:path");
process.on("uncaughtException", (error) => (console.error(`Not installed: ${error.message}`), process.exit(1)));
const [, staged, data, starter, launcher, version, downgrade] = process.argv;

// As cli/semver.ts orders them.
const compare = (a, b) => {
	const [mine, its] = [a, b].map((version) => {
		const [, numbers, pre] = /^([^-+]*)(?:-([^+]*))?/.exec(version);
		return [numbers.split("."), pre ? pre.split(".") : []];
	});
	const by = (one, other) => {
		const [x, y] = [one, other].map((part) => (/^[0-9]+$/.test(part) ? BigInt(part) : part));
		if (typeof x !== typeof y) return typeof x === "bigint" ? -1 : 1;
		return x < y ? -1 : x > y ? 1 : 0;
	};
	const all = (one, other) => one.map((part, at) => (at < other.length ? by(part, other[at]) : 1)).find((order) => order !== 0) ?? one.length - other.length;
	// A release comes after its pre-releases.
	return all(mine[0], its[0]) || (mine[1].length && its[1].length ? all(mine[1], its[1]) : its[1].length - mine[1].length);
};
// Held until this process ends, as pt update does (cli/versions.ts).
const state = join(data, "../../../.config/pi-term");
fs.mkdirSync(state, { recursive: true, mode: 0o700 });
const lock = new (require("node:sqlite").DatabaseSync)(join(state, "update.lock"), { timeout: 10_000 });
try {
	lock.exec("BEGIN EXCLUSIVE");
} catch (error) {
	throw error.errcode === 5 ? new Error("pt update is running. Wait until it is done, and run this again") : error;
}
const current = join(data, "current");
let installed;
try {
	installed = JSON.parse(fs.readFileSync(join(current, "release.json"), "utf8")).version;
} catch {
	// None, or a broken one.
}
if (/^[0-9]+[.][0-9]+[.][0-9]+([-+]|$)/.test(installed) && compare(version, installed) < 0 && downgrade !== "yes") {
	throw new Error(`pt ${installed} is installed, which is newer than ${version}. To go back to ${version}: --downgrade (... | sh -s -- --downgrade)`);
}

const same = (one, other) => {
	try {
		const [names, others] = [one, other].map((folder) => ["", ...fs.readdirSync(folder, { recursive: true }).sort()]);
		return names.join("\0") === others.join("\0") && names.every((name) => {
			const [a, b] = [one, other].map((folder) => join(folder, name));
			const [mine, its] = [a, b].map((path) => fs.lstatSync(path));
			return mine.mode === its.mode && (!mine.isSymbolicLink() || fs.readlinkSync(a) === fs.readlinkSync(b)) && (!mine.isFile() || (mine.size === its.size && fs.readFileSync(a).equals(fs.readFileSync(b))));
		});
	} catch {
		return false;
	}
};
// A copy that is there is never changed or deleted: a runner may run from it. One that differs keeps its folder, and
// this one goes beside it.
let folder;
for (let count = 1; ; count++) {
	folder = join(data, "versions", count === 1 ? version : `${version}.${count}`);
	if (same(staged, folder)) break;
	try {
		fs.renameSync(staged, folder);
		if (count > 1) console.error(`The pt ${version} that was there had been changed. It is left where it was, unused.`);
		break;
	} catch (error) {
		if (!["ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(error.code)) throw error;
		// Another run was first with it.
		if (same(staged, folder)) break;
	}
}

// Before `current`, so that nothing can fail once that has switched. Made in the staging folder: in ~/.local/bin, a command
// could have put a symlink in its way. A regular file: bubblewrap could not keep commands from replacing a symlink.
fs.renameSync(starter, launcher);

const target = `versions/${basename(folder)}`;
let before;
try {
	before = fs.readlinkSync(current);
} catch {
	// The first one.
}
const link = join(staged, "..", "current");
if (before !== target) {
	// For pt update --rollback, as cli/versions.ts has it.
	const history = join(data, "versions.json");
	let known = {};
	try {
		known = JSON.parse(fs.readFileSync(history, "utf8"));
	} catch {
		// None yet.
	}
	const { rolledBack, trying, ...rest } = Object(known);
	if (Array.isArray(rolledBack)) rest.rolledBack = rolledBack.filter((each) => each !== version);
	if (before !== undefined) {
		// A copy beside a changed one takes its place: what is gone back to is what was before that.
		// One whose release.json is broken is known by its folder.
		const name = basename(before);
		const changed = installed === version || name === version || (installed === undefined && name.startsWith(`${version}.`) && /^[0-9]+$/.test(name.slice(version.length + 1)));
		const former = changed ? rest.before?.[name] : name;
		rest.before = { ...rest.before, [basename(folder)]: former };
		fs.writeFileSync(join(staged, "..", "versions.json"), `${JSON.stringify(rest, null, "\t")}\n`, { mode: 0o600 });
		fs.renameSync(join(staged, "..", "versions.json"), history);
	}
	fs.symlinkSync(target, link);
	fs.renameSync(link, current);
	console.log("new");
}
'

place() {
	tar -xzf "$stage/$1" -C "$stage" || fail "it could not unpack $1. Is the disk full?"
	# Meant for another Node.
	unset NODE_OPTIONS NODE_PATH NODE_V8_COVERAGE
	# Apart: a shell may warn of its locale each time it starts.
	said=$("$stage/pt/pt" --version 2>"$stage/said") || fail "it doesn't run on this machine: $said$(cat "$stage/said")"
	[ "$said" = "$version" ] || fail "it says it is $said, not $version"
	{ printf '%s\n' "$starts" >"$stage/starter" && chmod 755 "$stage/starter"; } || fail "it could not write in $stage"
	changed=$("$stage/pt/node/bin/node" -e "$PLACE" -- "$stage/pt" "$data" "$stage/starter" "$launcher" "$version" "$downgrade") || exit 1
}

# Whether `pt` in the user's shell is this one, and else the line that makes it so.
check_path() {
	first=$(command -v pt)
	if [ -n "$first" ] && [ "$(CDPATH='' cd -P -- "$(dirname -- "$first")" 2>/dev/null && pwd -P)" = "$(CDPATH='' cd -P -- "$HOME/.local/bin" && pwd -P)" ]; then return; fi
	line='export PATH="$HOME/.local/bin:$PATH"'
	case "${SHELL##*/}" in
		zsh) file='~/.zshrc' ;;
		bash)
			file='~/.bashrc'
			if [ "$platform" = darwin-arm64 ]; then
				# A login shell, as Terminal opens, reads only the first of these. A new one would switch off the next.
				file='~/.bash_profile'
				for name in .profile .bash_login .bash_profile; do [ ! -e "$HOME/$name" ] || file="~/$name"; done
			fi
			;;
		fish) file='~/.config/fish/config.fish' line='fish_add_path --move ~/.local/bin' ;;
		*) file="your shell's startup file" ;;
	esac
	if [ -n "$first" ]; then why="Another pt comes first on your PATH: $first"; else why="$HOME/.local/bin is not on your PATH"; fi
	printf '\n%s. Make this the last line of %s, then open a new terminal:\n  %s\n' "$why" "$file" "$line"
}

main() {
	downgrade=
	for arg in "$@"; do
		case "$arg" in
			--downgrade) downgrade=yes ;;
			*) fail "unknown option $arg (there is only --downgrade)" ;;
		esac
	done
	find_platform
	settings
	[ "$(id -u)" != 0 ] || fail 'run it as yourself, without sudo: pt belongs to one user, and the agent must not run as root'
	case "${HOME:-}" in
		'') fail 'HOME is not set' ;;
		*[[:cntrl:]]*) fail 'HOME has a line break or another control character' ;;
		/?*) [ -d "$HOME" ] || fail "HOME is not a folder: $HOME" ;;
		*) fail "HOME is not a folder of yours: $HOME" ;;
	esac
	data="$HOME/.local/share/pi-term"
	launcher="$HOME/.local/bin/pt"
	check_tools
	# The folder it was started in may be gone, which each program would complain about.
	cd / || exit 1
	make_folders
	make_stage
	archive="pt-$version-$platform.tar.gz"
	download "$archive"
	place "$archive"

	if [ -n "$changed" ]; then printf 'Installed pt %s.\n' "$version"; else printf 'pt %s is installed already, and is as it should be.\n' "$version"; fi
	if [ -n "$changed" ] && grep -qs '/\.local/share/pi-term/current/pt' "$HOME/Library/LaunchAgents/com.pi-term.runner.plist" "$HOME/.config/systemd/user/pi-term-runner.service"; then
		printf 'The runner of this machine goes on with the version it started with. To switch it: pt runtime restart\n'
	fi
	check_path
	printf '\nNext, with the address of your PiTerm:\n  pt onboard <address>   lets the agent use this machine\n  pt login <address>     to chat from here\n'
}

main "$@"
}
