import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RUNNER_OSES, RUNNER_SANDBOXES } from "../src/runner/protocol.ts";
import { sandboxPathFilter } from "./access.ts";
import {
	automountRoots,
	describeWsl,
	detectPlatform,
	type HostFacts,
	hostFacts,
	iniValue,
	installReport,
	onWindowsDrive,
	runnerOs,
	runnerSandbox,
	windowsDriveOf,
	windowsDrives,
	withoutWindowsPath,
} from "./platform.ts";

/** A machine described by its files (contents, or "" for one that only exists) and environment; their parents are folders. */
function machine(given: Record<string, string | undefined>, env: Record<string, string> = {}, platform: NodeJS.Platform = "linux"): HostFacts {
	const files = Object.fromEntries(Object.entries(given).filter((entry): entry is [string, string] => entry[1] !== undefined));
	const dirs = new Set(Object.keys(files).flatMap((path) => path.split("/").slice(1, -1).map((_, i, parts) => `/${parts.slice(0, i + 1).join("/")}`)));
	return { platform, env, read: (path) => files[path], exists: (path) => path in files || dirs.has(path), directory: (path) => dirs.has(path) };
}

const WSL1_KERNEL = "Linux version 4.4.0-19041-Microsoft (Microsoft@Microsoft.com) (gcc version 5.4.0 (GCC) ) #1237-Microsoft Sat Sep 11 14:32:00 PST 2021\n";
const WSL2_KERNEL = "Linux version 5.15.153.1-microsoft-standard-WSL2 (root@941d701f84f1) (gcc (GCC) 12.2.0, GNU ld (GNU Binutils) 2.39) #1 SMP Fri Mar 29 23:14:13 UTC 2024\n";
const UBUNTU_KERNEL = "Linux version 6.8.0-45-generic (buildd@lcy02-amd64-115) (x86_64-linux-gnu-gcc-13 (Ubuntu 13.2.0-23ubuntu4) 13.2.0) #45-Ubuntu SMP PREEMPT_DYNAMIC\n";
const INTEROP = "enabled\ninterpreter /init\nflags: PF\noffset 0\nmagic 4d5a\n";

/** WSL 2's mount table: two drives (one mounted by hand at a name with a space), WSLg's and the drivers' 9p share. */
const WSL2_MOUNTS = [
	"61 66 0:58 / /mnt/wsl rw,relatime shared:1 - tmpfs none rw",
	"62 66 0:59 / /usr/lib/wsl/drivers ro,nosuid,nodev,noatime - 9p none ro,dirsync,aname=drivers;fmask=222;dmask=222,mmap,access=client,msize=65536,trans=fd,rfd=7,wfd=7",
	"63 66 0:60 / /mnt/wslg rw,relatime - tmpfs none rw",
	"96 66 0:72 / /mnt/c rw,noatime - 9p C:\\134 rw,dirsync,aname=drvfs;path=C:\\;uid=1000;gid=1000;symlinkroot=/mnt/,mmap,access=client,msize=65536,trans=fd,rfd=5,wfd=5",
	"97 66 0:73 / /media/backup\\040disk rw,noatime - 9p E:\\134 rw,dirsync,aname=drvfs;path=E:\\;uid=1000;gid=1000,mmap,access=client,msize=65536,trans=fd,rfd=5,wfd=5",
].join("\n");

const wsl2 = (extra: Record<string, string | undefined> = {}, env: Record<string, string> = { WSL_DISTRO_NAME: "Ubuntu" }) =>
	machine(
		{
			"/proc/version": WSL2_KERNEL,
			"/proc/sys/kernel/osrelease": "5.15.153.1-microsoft-standard-WSL2\n",
			"/proc/sys/fs/binfmt_misc/WSLInterop": INTEROP,
			"/proc/self/mountinfo": WSL2_MOUNTS,
			"/run/WSL/1_interop": "",
			"/init": "",
			"/mnt/c/Windows": "",
			...extra,
		},
		env,
	);

describe("telling WSL from Linux", () => {
	it("WSL 1: its made-up Microsoft kernel, drvfs drives, and the runner's refusal to run its sandbox there", () => {
		const facts = machine(
			{
				"/proc/version": WSL1_KERNEL,
				"/proc/sys/kernel/osrelease": "4.4.0-19041-Microsoft\n",
				"/proc/sys/fs/binfmt_misc/WSLInterop": INTEROP,
				"/proc/self/mountinfo": "5 0 0:12 / /mnt/c rw,noatime shared:5 - drvfs C:\\134 rw,case=off",
			},
			{ WSL_DISTRO_NAME: "Ubuntu-18.04" },
		);
		const host = detectPlatform(facts);
		expect(host).toEqual({
			os: "wsl",
			wsl: {
				version: 1,
				distro: "Ubuntu-18.04",
				interop: true,
				systemd: { configured: false, running: false },
				automountRoot: "/mnt",
				roots: ["/mnt"],
				drives: ["/mnt/c"],
			},
		});
		expect(runnerOs(host)).toBe("wsl");
	});

	it("WSL 2 with systemd: configured in /etc/wsl.conf and running, the interop entry WSL registers after systemd", () => {
		const host = detectPlatform(
			wsl2({
				"/etc/wsl.conf": "# managed by hand\n[boot]\nsystemd = true  # turn on systemd\n\n[user]\ndefault=me\n",
				"/run/systemd/system": "",
				"/proc/sys/fs/binfmt_misc/WSLInterop": undefined,
				"/proc/sys/fs/binfmt_misc/WSLInterop-late": INTEROP,
			}),
		);
		expect(host.os).toBe("wsl");
		expect(host.wsl).toMatchObject({ version: 2, distro: "Ubuntu", interop: true, systemd: { configured: true, running: true } });
		expect(host.wsl?.drives).toEqual(["/media/backup disk", "/mnt/c"]);
	});

	it("WSL 2 without systemd, and with it configured but WSL not yet restarted", () => {
		expect(detectPlatform(wsl2()).wsl).toMatchObject({ version: 2, systemd: { configured: false, running: false } });
		expect(detectPlatform(wsl2({ "/etc/wsl.conf": "[boot]\nsystemd=true\n" })).wsl?.systemd).toEqual({ configured: true, running: false });
		expect(detectPlatform(wsl2({ "/etc/wsl.conf": "[boot]\nsystemd=false\n" })).wsl?.systemd).toEqual({ configured: false, running: false });
	});

	it("WSL 2 on a custom kernel without the marker, from the distro's own signs; interop turned off", () => {
		const custom = { "/proc/version": "Linux version 6.6.36-custom (me@box)\n", "/proc/sys/kernel/osrelease": "6.6.36-custom\n" };
		expect(detectPlatform(wsl2(custom)).wsl?.version).toBe(2);
		// Under a systemd service WSL_DISTRO_NAME may be missing: the interop entry or /run/WSL still tell.
		expect(detectPlatform(wsl2(custom, {})).wsl).toMatchObject({ version: 2 });
		expect(detectPlatform(wsl2(custom, {})).wsl?.distro).toBeUndefined();
		const off = detectPlatform(wsl2({ "/proc/sys/fs/binfmt_misc/WSLInterop": "disabled\ninterpreter /init\nflags: PF\noffset 0\nmagic 4d5a\n" }));
		expect(off.wsl?.interop).toBe(false);
	});

	it("plain Linux: no marker and no WSL signs", () => {
		const host = detectPlatform(machine({ "/proc/version": UBUNTU_KERNEL, "/proc/sys/kernel/osrelease": "6.8.0-45-generic\n", "/mnt/c": "" }));
		expect(host).toEqual({ os: "linux" });
		expect(runnerOs(host)).toBe("linux");
	});

	it("a container is plain Linux, even on a WSL 2 kernel (Docker Desktop's)", () => {
		expect(detectPlatform(machine({ "/proc/version": WSL2_KERNEL, "/.dockerenv": "" }))).toEqual({ os: "linux", container: true });
		expect(detectPlatform(machine({ "/proc/version": UBUNTU_KERNEL, "/run/.containerenv": "" }))).toEqual({ os: "linux", container: true });
		expect(detectPlatform(machine({ "/proc/version": WSL2_KERNEL }, { container: "podman" }))).toEqual({ os: "linux", container: true });
	});

	it("WSL despite a container variable: WSL's own container=wsl (it starts systemd with it), an empty one, or one where /run/WSL shows", () => {
		for (const container of ["wsl", ""]) expect(detectPlatform(wsl2({}, { container })).os).toBe("wsl");
		expect(detectPlatform(wsl2({}, { container: "lxc" })).os).toBe("wsl");
		// Without WSL's interop servers, the variable still means a container.
		expect(detectPlatform(wsl2({ "/run/WSL/1_interop": undefined }, { container: "lxc" }))).toEqual({ os: "linux", container: true });
	});

	it("WSL despite /.dockerenv or /run/.containerenv, which a distro made with docker export and wsl --import keeps", () => {
		for (const marker of ["/.dockerenv", "/run/.containerenv"]) {
			const imported = detectPlatform(wsl2({ [marker]: "" }));
			expect(imported.os).toBe("wsl");
			expect(imported.wsl).toMatchObject({ version: 2, interop: true, drives: ["/media/backup disk", "/mnt/c"] });
			// Under a systemd service, without WSL_DISTRO_NAME: /run/WSL still tells.
			expect(detectPlatform(wsl2({ [marker]: "" }, {})).os).toBe("wsl");
			// WSL_DISTRO_NAME alone too.
			expect(detectPlatform(wsl2({ [marker]: "", "/run/WSL/1_interop": undefined })).os).toBe("wsl");
		}
		// WSL 1 runs no containers.
		expect(detectPlatform(machine({ "/proc/version": WSL1_KERNEL, "/.dockerenv": "" })).os).toBe("wsl");
	});

	it("a container on Docker Desktop stays one, though a privileged one that mounts binfmt_misc sees WSL's VM-wide entry", () => {
		const docker = { "/proc/version": WSL2_KERNEL, "/.dockerenv": "", "/proc/sys/fs/binfmt_misc/WSLInterop": INTEROP };
		expect(detectPlatform(machine(docker))).toEqual({ os: "linux", container: true });
		expect(detectPlatform(machine({ ...docker, "/.dockerenv": undefined }, { container: "docker" }))).toEqual({ os: "linux", container: true });
	});

	it("macOS and anything else", () => {
		expect(detectPlatform(machine({}, {}, "darwin"))).toEqual({ os: "darwin" });
		expect(detectPlatform(machine({}, {}, "win32"))).toEqual({ os: "other" });
		expect(runnerOs({ os: "darwin" })).toBe("darwin");
	});
});

describe("what the hello reports", () => {
	it("os: WSL as wsl, a container on a WSL kernel as linux, so the agent is told the commands that work there", () => {
		expect(runnerOs(detectPlatform(wsl2()))).toBe("wsl");
		expect(runnerOs(detectPlatform(wsl2({}, {})))).toBe("wsl");
		expect(runnerOs(detectPlatform(machine({ "/proc/version": WSL2_KERNEL, "/.dockerenv": "" })))).toBe("linux");
		expect(runnerOs(detectPlatform(machine({ "/proc/version": UBUNTU_KERNEL })))).toBe("linux");
		expect(runnerOs(detectPlatform(machine({}, {}, "darwin")))).toBe("darwin");
		for (const host of [wsl2(), machine({ "/proc/version": UBUNTU_KERNEL }), machine({}, {}, "darwin"), machine({}, {}, "win32")]) {
			expect(RUNNER_OSES).toContain(runnerOs(detectPlatform(host)));
		}
	});

	it("sandbox: bwrap on Linux and WSL while it can run, seatbelt on macOS, the container in the cloud, else none", () => {
		expect(runnerSandbox("linux", "sandbox", undefined)).toBe("bwrap");
		expect(runnerSandbox("wsl", "sandbox", undefined)).toBe("bwrap");
		// bubblewrap missing or blocked (or WSL 1): shell and file tools are refused, not confined.
		expect(runnerSandbox("linux", "sandbox", "bubblewrap is not installed")).toBe("none");
		expect(runnerSandbox("wsl", "sandbox", "WSL 1 has no Linux kernel namespaces")).toBe("none");
		expect(runnerSandbox("darwin", "sandbox", undefined)).toBe("seatbelt");
		expect(runnerSandbox("linux", "container", undefined)).toBe("container");
		expect(runnerSandbox("other", "sandbox", undefined)).toBe("none");
		for (const value of [runnerSandbox("linux", "sandbox", undefined), runnerSandbox("darwin", "sandbox", undefined), runnerSandbox("linux", "container", undefined), runnerSandbox("other", "sandbox", undefined)]) {
			expect(RUNNER_SANDBOXES).toContain(value);
		}
	});

	it("is what runner/main.ts sends (it connects as it loads, so it can't be imported here)", () => {
		const main = readFileSync(join(import.meta.dirname, "main.ts"), "utf8");
		expect(main).toMatch(/^const os: RunnerOs = runnerOs\(\);$/m);
		expect(main).toContain("runnerSandbox(os, access.policy().shell, access.sandboxUnavailable())");
		expect(main).toMatch(/^\t+os,$/m);
		expect(main).toMatch(/^\t+sandbox: sandbox\(\),$/m);
		expect(main).toContain("os: runnerOs(),");
		expect(main).not.toContain("osFamily");
	});
});

describe("Windows drives", () => {
	it("are drvfs mounts, 9p mounts serving drvfs, 9p or virtiofs mounts at a drive letter, and any letter folder", () => {
		const mounts = [
			"1 0 0:1 / /mnt/d rw - virtiofs drvfsD rw",
			"2 0 0:2 / /usr/lib/wsl/drivers ro - 9p none ro,aname=drivers;fmask=222",
			"3 0 0:3 / /srv/share rw - 9p share rw,trans=virtio",
			"4 0 0:4 / /data rw - drvfs F:\\134 rw",
		].join("\n");
		expect(windowsDrives(mounts, "/mnt", (path) => path === "/mnt/z")).toEqual(["/data", "/mnt/d", "/mnt/z"]);
		expect(windowsDrives(undefined, "/mnt", () => false)).toEqual([]);
	});

	it("are every virtiofs mount, wherever it is: virtiofs mode's shared mount under /run/wsl, a drive mounted off the letters, a bind of a drive folder", () => {
		// As WSL's drvfs.cpp mounts them: one virtiofs device for every drive, each a GUID-named folder of it bound to its letter.
		const guid = "3e5a5b6c-1f2d-4c3b-9a8e-7d6c5b4a3f2e";
		const mounts = [
			"40 30 0:41 / /run/wsl/virtiofs-mounts/drvfs rw,relatime - virtiofs drvfs rw",
			`41 30 0:41 /${guid} /mnt/c rw,noatime - virtiofs drvfs rw`,
			"42 30 0:42 / /media/usb rw,noatime - virtiofs 8f0e1d2c-3b4a-5968-7a6b-5c4d3e2f1a0b rw",
			`43 30 0:41 /${guid}/Users/me /home/me/win rw,noatime - virtiofs drvfs rw`,
			"44 30 0:43 / /home/me/c9 rw,noatime - 9p C:\\134 rw,aname=drvfs;path=C:\\;symlinkroot=/mnt/",
		].join("\n");
		expect(windowsDrives(mounts, "/mnt", () => false)).toEqual(["/home/me/c9", "/home/me/win", "/media/usb", "/mnt/c", "/run/wsl/virtiofs-mounts/drvfs"]);
	});

	it("count only folders at the letters: not a file or a symlink there, whose target is a Linux folder", () => {
		expect(detectPlatform(wsl2({ "/mnt/e": "" })).wsl?.drives).toEqual(["/media/backup disk", "/mnt/c"]);
		const dir = mkdtempSync(join(tmpdir(), "pi-term-letters-"));
		try {
			mkdirSync(join(dir, "c"));
			mkdirSync(join(dir, "linux"));
			symlinkSync(join(dir, "linux"), join(dir, "d"));
			writeFileSync(join(dir, "e"), "");
			const facts: HostFacts = {
				...hostFacts,
				platform: "linux",
				env: { WSL_DISTRO_NAME: "Ubuntu" },
				read: (path) => (path === "/etc/wsl.conf" ? `[automount]\nroot=${dir}\n` : path === "/proc/version" ? WSL2_KERNEL : undefined),
			};
			expect(detectPlatform(facts).wsl?.drives).toEqual([join(dir, "c")]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("nested: a path is on the deepest drive that holds it", () => {
		const drives = ["/mnt/c", "/mnt/c/mounted", "/mnt/d"];
		expect(windowsDriveOf("/mnt/c/mounted/x", drives)).toBe("/mnt/c/mounted");
		expect(windowsDriveOf("/mnt/c/mounted", drives)).toBe("/mnt/c/mounted");
		expect(windowsDriveOf("/mnt/c/mountedx", drives)).toBe("/mnt/c");
		expect(windowsDriveOf("/home/x", drives)).toBeUndefined();
	});

	it("keep WSL's shared folders where the mounted drives show the root WSL booted with, not only where wsl.conf says now", () => {
		// Booted with root=/windir, the file since edited back to the default, WSL not restarted.
		const live = "96 66 0:72 / /windir/c rw,noatime - 9p C:\\134 rw,dirsync,aname=drvfs;path=C:\\;symlinkroot=/windir/,mmap,trans=fd";
		const pending = detectPlatform(wsl2({ "/proc/self/mountinfo": live, "/etc/wsl.conf": "[automount]\nroot=/mnt\n" }));
		expect(pending.wsl?.automountRoot).toBe("/mnt");
		expect(pending.wsl?.roots).toEqual(["/mnt", "/windir"]);
		// The symlinkroot alone (a drive mounted elsewhere, by hand), or a virtiofs drive at a letter (no options to read).
		expect(automountRoots("1 0 0:1 / /data rw - 9p E:\\134 rw,aname=drvfs;path=E:\\;symlinkroot=/w/", undefined)).toEqual(["/mnt", "/w"]);
		expect(automountRoots("1 0 0:1 /x /top/c rw - virtiofs drvfs rw", undefined)).toEqual(["/mnt", "/top"]);
		// An empty root is / to WSL.
		expect(detectPlatform(wsl2({ "/etc/wsl.conf": "[automount]\nroot=\n" })).wsl?.roots).toEqual(["/", "/mnt"]);
		expect(detectPlatform(wsl2()).wsl?.roots).toEqual(["/mnt"]);
	});

	it("follow /etc/wsl.conf's automount root, / included", () => {
		const moved = detectPlatform(wsl2({ "/etc/wsl.conf": "[automount]\nroot = /windir/\n", "/windir/c/Windows": "" }));
		expect(moved.wsl?.automountRoot).toBe("/windir");
		expect(moved.wsl?.drives).toContain("/windir/c");
		const top = detectPlatform(wsl2({ "/etc/wsl.conf": "[automount]\nroot=/\n", "/c/Windows": "" }));
		expect(top.wsl?.automountRoot).toBe("/");
		expect(top.wsl?.drives).toContain("/c");
		expect(detectPlatform(wsl2({ "/etc/wsl.conf": "[automount]\nroot=windir\n" })).wsl?.automountRoot).toBe("/mnt");
	});

	it("include the letter folders under the root, mounted or not, and nothing else there", () => {
		const wsl = { drives: ["/mnt/c"], automountRoot: "/mnt" };
		expect(onWindowsDrive("/mnt/c/Users/me", wsl)).toBe(true);
		expect(onWindowsDrive("/mnt/q", wsl)).toBe(true);
		expect(onWindowsDrive("/mnt/wsl", wsl)).toBe(false);
		expect(onWindowsDrive("/mnt/cc", wsl)).toBe(false);
		expect(onWindowsDrive("/home/me/mnt/c", wsl)).toBe(false);
	});
});

describe("PATH without Windows folders", () => {
	const wsl = { drives: ["/mnt/c", "/media/backup disk"], automountRoot: "/mnt" };
	const path = [
		"/home/me/.local/bin",
		"/usr/local/bin",
		"/usr/bin",
		"/mnt/c/WINDOWS/system32",
		"/mnt/c/Users/me/AppData/Local/Microsoft/WindowsApps",
		"",
		"/mnt/d/tools",
		"/media/backup disk/bin",
		"/mnt/wsl/bin",
		"/bin",
	].join(":");
	const kept = "/home/me/.local/bin:/usr/local/bin:/usr/bin:/mnt/wsl/bin:/bin";

	it("drops entries on a drive or under a drive letter, and empty ones", () => {
		expect(withoutWindowsPath(path, wsl)).toBe(kept);
		expect(withoutWindowsPath("/c/Windows:/usr/bin", { drives: [], automountRoot: "/" })).toBe("/usr/bin");
	});

	it("the shell wrapper's sh does the same, and never leaves an unset PATH empty", () => {
		const sh = (env: Record<string, string>, root = wsl) =>
			spawnSync("/bin/sh", ["-c", `${sandboxPathFilter(root)}printf '%s|%s' "\${PATH-unset}" "$-"`], { env, encoding: "utf8" }).stdout;
		expect(sh({ PATH: path })).toMatch(new RegExp(`^${kept.replaceAll("/", "\\/")}\\|[^f]*$`));
		expect(sh({ PATH: "/c/Windows:/usr/bin:" }, { drives: [], automountRoot: "/" })).toMatch(/^\/usr\/bin\|/);
		// sh's own default (or none), not an empty PATH, which would find nothing.
		expect(sh({})).not.toMatch(/^\|/);
		// Globbing is on again for the command, and the loop's variables are gone.
		const glob = spawnSync("/bin/sh", ["-c", "echo /bin/s?"], { encoding: "utf8" }).stdout;
		expect(spawnSync("/bin/sh", ["-c", `${sandboxPathFilter(wsl)}echo "\${kept-gone} \${entry-gone}"; echo /bin/s?`], { env: { PATH: path }, encoding: "utf8" }).stdout).toBe(
			`gone gone\n${glob}`,
		);
	});
});

describe("what install.sh and the log are told", () => {
	const wsl = detectPlatform(wsl2());

	it("reports WSL's version, systemd, interop, the PATH for the unit and the folders on a Windows drive", () => {
		expect(
			installReport(wsl, { repo: "/mnt/c/code/pi-term", folders: ["/home/me/workspace", "/mnt/c/Users/me/proj", "/mnt/q"], path: "/usr/bin:/mnt/c/WINDOWS:/bin" }),
		).toEqual(["os=wsl", "wsl=2", "distro=Ubuntu", "systemd=off", "interop=on", "path=/usr/bin:/bin", "slow=/mnt/c/code/pi-term", "slow=/mnt/c/Users/me/proj", "slow=/mnt/q"]);
		expect(installReport(detectPlatform(wsl2({ "/etc/wsl.conf": "[boot]\nsystemd=true\n" })), { repo: "/home/me/pi-term", folders: [], path: "" })).toContain(
			"systemd=configured",
		);
		expect(installReport({ os: "linux" }, { repo: "/mnt/c/x", folders: [], path: "/mnt/c" })).toEqual(["os=linux"]);
	});

	it("logs what the machine is and what to do about systemd", () => {
		const line = describeWsl(wsl.wsl!);
		expect(line).toContain("WSL 2 (Ubuntu)");
		expect(line).toContain("systemd=true in /etc/wsl.conf");
		expect(line).toContain("Windows interop on, closed to commands");
		expect(line).toContain("/mnt/c");
	});

	it("reads /etc/wsl.conf like WSL: sections and keys in any case, comments, quotes, the last value", () => {
		const conf = "[Boot]\nSystemd=false\n; a comment\n[network]\nsystemd=true\n[boot]\n  systemd = \"true\" # yes\n";
		expect(iniValue(conf, "boot", "systemd")).toBe("true");
		expect(iniValue(conf, "automount", "root")).toBeUndefined();
		expect(iniValue(undefined, "boot", "systemd")).toBeUndefined();
	});
});
