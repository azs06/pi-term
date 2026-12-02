import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * The pi-term-sandbox .deb's maintainer scripts (packaging/pi-term-sandbox), run for real against a throwaway
 * /etc/apparmor.d, cache and /proc and /sys files: each path the scripts name is one variable at the top, pointed
 * here. apparmor_parser is a stub that logs what it is asked and fails a load when STUB_FAIL names the file.
 */
const PACKAGE = join(import.meta.dirname, "../../packaging/pi-term-sandbox");
const SHELLS = ["sh", ...(existsSync("/bin/dash") ? ["dash"] : [])];

let root: string;
let dest: string;
const paths = () => ({
	SRC: join(PACKAGE, "apparmor"),
	DEST: dest,
	CACHE: join(root, "cache"),
	RESTRICT: join(root, "restrict"),
	ENABLED: join(root, "enabled"),
	SECURITYFS: join(root, "securityfs"),
});

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-term-deb-"));
	dest = join(root, "apparmor.d");
	mkdirSync(join(dest, "disable"), { recursive: true });
	mkdirSync(join(root, "cache/0123abcd.0"), { recursive: true });
	mkdirSync(join(root, "securityfs"));
	mkdirSync(join(root, "stubs"));
	writeFileSync(join(root, "restrict"), "1\n");
	writeFileSync(join(root, "enabled"), "Y\n");
	writeFileSync(
		join(root, "stubs/apparmor_parser"),
		`#!/bin/sh
echo "$*" >> "${join(root, "parser.log")}"
for last; do :; done
case "$1" in -r) [ -n "\${STUB_FAIL:-}" ] && [ "\${last##*/}" = "$STUB_FAIL" ] && { echo "Conflicting attachment" >&2; exit 1; } ;; esac
exit 0
`,
	);
	chmodSync(join(root, "stubs/apparmor_parser"), 0o755);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The script with its paths pointed into `root`. */
function script(name: "postinst" | "postrm"): string {
	let text = readFileSync(join(PACKAGE, name), "utf8");
	for (const [key, value] of Object.entries(paths())) text = text.replace(new RegExp(`^${key}=.*$`, "m"), `${key}='${value}'`);
	const file = join(root, name);
	writeFileSync(file, text);
	return file;
}

function run(name: "postinst" | "postrm", arg: string, shell = "sh", extra: NodeJS.ProcessEnv = {}) {
	const ran = spawnSync(shell, [script(name), arg], { env: { PATH: `${join(root, "stubs")}:/usr/bin:/bin`, ...extra }, encoding: "utf8" });
	return { code: ran.status, output: `${ran.stdout}${ran.stderr}` };
}

const parser = () => (existsSync(join(root, "parser.log")) ? readFileSync(join(root, "parser.log"), "utf8").trim().split("\n") : []);
const clearParser = () => rmSync(join(root, "parser.log"), { force: true });
const ours = (name: string) => join(dest, `pi-term-sandbox-${name}`);
/** Ubuntu's bwrap-userns-restrict, as a user copies it in: the same profile names as the package's. */
const UBUNTU_BWRAP = "abi <abi/4.0>,\ninclude <tunables/global>\nprofile bwrap /usr/bin/bwrap flags=(attach_disconnected) {\n  allow userns,\n}\nprofile unpriv_bwrap flags=(attach_disconnected) {\n}\n";

describe("the pi-term-sandbox package's maintainer scripts", () => {
	it("share one copy of the functions that decide what to take out", () => {
		const shared = (name: string) => /^# --- shared with .*$([\s\S]*)^# --- end of what is shared with/m.exec(readFileSync(join(PACKAGE, name), "utf8"))?.[1];
		expect(shared("postinst")).toBeTruthy();
		expect(shared("postinst")).toBe(shared("postrm"));
	});

	for (const shell of SHELLS) {
		describe(`under ${shell}`, () => {
			it("where AppArmor restricts user namespaces, adds and loads both profiles, and says so", () => {
				const ran = run("postinst", "configure", shell);
				expect(ran.code).toBe(0);
				for (const name of ["bwrap", "pasta"]) {
					expect(readFileSync(ours(name), "utf8")).toBe(readFileSync(join(PACKAGE, "apparmor", `pi-term-sandbox-${name}`), "utf8"));
					expect(statSync(ours(name)).mode & 0o777).toBe(0o644);
					expect(parser()).toContain(`-r -T -W ${ours(name)}`);
					expect(ran.output).toContain(`loaded the AppArmor profile for /usr/bin/${name} (${ours(name)})`);
				}
			});

			it("where the restriction is off (0), adds none, and takes out the ones it added before", () => {
				run("postinst", "configure", shell);
				writeFileSync(join(root, "restrict"), "0\n");
				clearParser();
				const ran = run("postinst", "configure", shell);
				expect(ran.code).toBe(0);
				expect(ran.output).toContain("restriction is off (kernel.apparmor_restrict_unprivileged_userns=0); no profiles needed");
				expect(ran.output).toContain("sudo dpkg-reconfigure pi-term-sandbox");
				expect(existsSync(ours("bwrap"))).toBe(false);
				expect(existsSync(ours("pasta"))).toBe(false);
				// No other file has their names, so the kernel's are this package's.
				expect(parser()).toEqual([`-R ${ours("bwrap")}`, `-R ${ours("pasta")}`]);
			});

			it("steps aside for a file with one of its names, reloading that file rather than unloading the name", () => {
				run("postinst", "configure", shell);
				// Ubuntu's own profile appears later (copied in, or a release upgrade); the package is configured again.
				writeFileSync(join(dest, "bwrap-userns-restrict"), UBUNTU_BWRAP);
				clearParser();
				const ran = run("postinst", "configure", shell);
				expect(ran.code).toBe(0);
				expect(ran.output).toContain(`${join(dest, "bwrap-userns-restrict")} already has a profile for /usr/bin/bwrap`);
				expect(existsSync(ours("bwrap"))).toBe(false);
				expect(parser()).not.toContain(`-R ${ours("bwrap")}`);
				expect(parser()).toContain(`-r -T -W ${join(dest, "bwrap-userns-restrict")}`);
				// pasta is untouched by it.
				expect(existsSync(ours("pasta"))).toBe(true);
			});

			it("steps aside for a profile of another name attached to the same program, unloading only its own", () => {
				run("postinst", "configure", shell);
				writeFileSync(join(dest, "usr.bin.pasta"), "abi <abi/3.0>,\nprofile passt_pasta /usr/bin/pasta{,.avx2} flags=(attach_disconnected) { # upstream\n  userns,\n}\n");
				clearParser();
				run("postinst", "configure", shell);
				expect(existsSync(ours("pasta"))).toBe(false);
				expect(parser()).toEqual(expect.arrayContaining([`-R ${ours("pasta")}`, `-r -T -W ${join(dest, "usr.bin.pasta")}`]));
				expect(existsSync(ours("bwrap"))).toBe(true);
			});

			it("counts only files AppArmor loads: not backups, packaging leftovers, dot files or disabled ones, and a rule is no profile", () => {
				for (const name of ["bwrap-userns-restrict.dpkg-old", "bwrap-userns-restrict.dpkg-dist", "bwrap~", ".bwrap", "bwrap.orig", "bwrap.rpmsave", "disabled-bwrap"]) {
					writeFileSync(join(dest, name), UBUNTU_BWRAP);
				}
				symlinkSync(join(dest, "disabled-bwrap"), join(dest, "disable/disabled-bwrap"));
				// A profile that runs bwrap, and one whose name only starts like it.
				writeFileSync(join(dest, "flatpak"), "profile flatpak /usr/bin/flatpak flags=(unconfined) {\n  /usr/bin/bwrap rix,\n  allow px /usr/bin/bwrap -> bwrap,\n}\nprofile bwrapper /usr/bin/bwrapper {\n}\n");
				const ran = run("postinst", "configure", shell);
				expect(ran.output).not.toContain("already has");
				expect(existsSync(ours("bwrap"))).toBe(true);
				// AppArmor does load a *.bak (it is not on its list), so that one counts.
				writeFileSync(join(dest, "bwrap-userns-restrict.bak"), UBUNTU_BWRAP);
				expect(run("postinst", "configure", shell).output).toContain(`${join(dest, "bwrap-userns-restrict.bak")} already has a profile for /usr/bin/bwrap`);
			});

			it("never reports a profile loaded that failed to load: it is removed, with the error and how to try again", () => {
				const ran = run("postinst", "configure", shell, { STUB_FAIL: "pi-term-sandbox-pasta" });
				expect(ran.code).toBe(0);
				expect(ran.output).toContain(`error: could not load ${ours("pasta")}: Conflicting attachment`);
				expect(ran.output).not.toContain("loaded the AppArmor profile for /usr/bin/pasta");
				expect(ran.output).toContain("error: no AppArmor profile for pasta, so the pi-term runner cannot use it here");
				expect(ran.output).toContain("sudo dpkg-reconfigure pi-term-sandbox");
				expect(existsSync(ours("pasta"))).toBe(false);
				expect(ran.output).toContain("loaded the AppArmor profile for /usr/bin/bwrap");
			});

			it("with AppArmor not running, adds them for its next start and loads nothing", () => {
				writeFileSync(join(root, "enabled"), "N\n");
				const ran = run("postinst", "configure", shell);
				expect(ran.output).toContain(`added ${ours("bwrap")}; AppArmor is not running, so it loads when AppArmor starts`);
				expect(parser().filter((line) => !line.startsWith("-Q -K"))).toEqual([]);
			});

			it("postrm takes out only its own files and cache entries, and reloads a file that has a name rather than unload it", () => {
				run("postinst", "configure", shell);
				for (const name of ["pi-term-sandbox-bwrap", "pi-term-sandbox-pasta", "bwrap-userns-restrict"]) writeFileSync(join(root, "cache/0123abcd.0", name), "cached");
				writeFileSync(join(dest, "bwrap-userns-restrict"), UBUNTU_BWRAP);
				clearParser();
				expect(run("postrm", "upgrade", shell).code).toBe(0);
				expect(parser()).toEqual([]);
				expect(existsSync(ours("bwrap"))).toBe(true);
				const ran = run("postrm", "remove", shell);
				expect(ran.code).toBe(0);
				expect(existsSync(ours("bwrap"))).toBe(false);
				expect(existsSync(ours("pasta"))).toBe(false);
				expect(parser()).toEqual([`-r -T -W ${join(dest, "bwrap-userns-restrict")}`, `-R ${ours("pasta")}`]);
				expect(existsSync(join(dest, "bwrap-userns-restrict"))).toBe(true);
				expect(existsSync(join(root, "cache/0123abcd.0/bwrap-userns-restrict"))).toBe(true);
				expect(existsSync(join(root, "cache/0123abcd.0/pi-term-sandbox-bwrap"))).toBe(false);
				expect(existsSync(join(root, "cache/0123abcd.0/pi-term-sandbox-pasta"))).toBe(false);
			});
		});
	}
});
