import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	AccessControl,
	type AccessPolicy,
	builtInDeny,
	bwrapArgs,
	bwrapFailure,
	denyPlaceholders,
	linuxRuntimeDeny,
	PASTA_DNS,
	type PathKind,
	pastaArgs,
	pastaFailure,
	pastaLoopback,
	probePasta,
	sandboxResolvConf,
	shellCommand,
} from "./access.ts";

const HOME = "/home/u";

const policy = (over: Partial<AccessPolicy>): AccessPolicy => ({
	grants: [],
	deny: [],
	readOnly: [],
	toolPaths: [],
	toolWritePaths: [],
	shellEnv: {},
	scratch: ["/tmp"],
	shell: "sandbox",
	summary: { folders: [] },
	...over,
});

/** A merged-/usr machine: /bin and /lib link into /usr, and these paths exist. */
const files: Record<string, PathKind> = {
	"/usr": "dir",
	"/bin": { symlink: "usr/bin" },
	"/lib": { symlink: "usr/lib" },
	"/etc/resolv.conf": { symlink: "../run/systemd/resolve/stub-resolv.conf" },
	"/etc/ssl": "dir",
	"/etc/passwd": "file",
	[`${HOME}/.ssh`]: "dir",
	[`${HOME}/.npmrc`]: "file",
	[`${HOME}/.config`]: "dir",
	[`${HOME}/.config/gcloud`]: "dir",
	[`${HOME}/.config/pi-term`]: "dir",
	[`${HOME}/code`]: "dir",
	[`${HOME}/code/app`]: "dir",
	[`${HOME}/code/app/private`]: "dir",
};
const kind = (path: string): PathKind => files[path] ?? "missing";
const args = (p: AccessPolicy, extraReads?: string[]) => bwrapArgs(p, { tmp: "/state/sandbox/tmp", kind, extraReads });

/** Each mount or mask as [flag, ...its paths], in order. */
function mounts(argv: string[]): string[][] {
	const two = new Set(["--bind-try", "--ro-bind-try", "--ro-bind", "--symlink"]);
	const one = new Set(["--tmpfs", "--remount-ro"]);
	const out: string[][] = [];
	for (let i = 0; i < argv.length; i++) {
		if (two.has(argv[i])) out.push(argv.slice(i, (i += 2) + 1));
		else if (one.has(argv[i])) out.push(argv.slice(i, (i += 1) + 1));
	}
	return out;
}
const at = (list: string[][], entry: string[]) => list.findIndex((m) => m.join(" ") === entry.join(" "));

describe("bubblewrap arguments", () => {
	it("isolates everything, the network too, and keeps the session to itself", () => {
		const argv = args(policy({}));
		for (const flag of ["--unshare-user-try", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try", "--unshare-net", "--die-with-parent", "--new-session"]) {
			expect(argv).toContain(flag);
		}
		expect(argv.join(" ")).toContain("--proc /proc --dev /dev");
		expect(argv).not.toContain("--share-net");
		expect(argv).not.toContain("--uid");
	});

	it("makes its own root read-only once everything is mounted, unless a read-write grant of / is mounted there", () => {
		const argv = args(policy({ grants: [{ path: `${HOME}/code`, write: true }] }));
		expect(argv.slice(-2)).toEqual(["--remount-ro", "/"]);
		expect(args(policy({ grants: [{ path: "/", write: false }] })).join(" ")).toContain("--remount-ro /");
		expect(args(policy({ grants: [{ path: "/", write: true }] })).join(" ")).not.toContain("--remount-ro / ");
		expect(args(policy({ grants: [{ path: "/", write: true }] })).slice(-2)).not.toEqual(["--remount-ro", "/"]);
	});

	it("keeps the host's network only for the file helper, which runs no command", () => {
		const argv = bwrapArgs(policy({}), { tmp: "/t", kind, hostNetwork: true });
		expect(argv).not.toContain("--unshare-net");
		expect(mounts(argv)).toContainEqual(["--ro-bind-try", "/etc/resolv.conf", "/etc/resolv.conf"]);
	});

	it("under pasta, keeps pasta's network namespace, the user's own ids, and pasta's DNS", () => {
		const pasta = { resolvConf: "/state/sandbox/resolv.conf", uid: 1000, gid: 1001 };
		const argv = bwrapArgs(policy({}), { tmp: "/state/sandbox/tmp", kind, pasta });
		expect(argv).not.toContain("--unshare-net");
		expect(argv).not.toContain("--share-net");
		expect(argv.join(" ")).toContain("--uid 1000 --gid 1001");
		const m = mounts(argv);
		expect(m).toContainEqual(["--ro-bind-try", "/state/sandbox/resolv.conf", "/etc/resolv.conf"]);
		expect(m.filter((entry) => entry[2] === "/etc/resolv.conf")).toHaveLength(1);
		// Even where a grant of / already shows the host's.
		const root = mounts(bwrapArgs(policy({ grants: [{ path: "/", write: false }] }), { tmp: "/t", kind, pasta }));
		expect(at(root, ["--ro-bind-try", "/state/sandbox/resolv.conf", "/etc/resolv.conf"])).toBeGreaterThan(at(root, ["--ro-bind-try", "/", "/"]));
	});

	it("drops the variables that point outside the sandbox, keeping the rest", () => {
		const argv = args(policy({})).join(" ");
		for (const name of ["DBUS_SESSION_BUS_ADDRESS", "SSH_AUTH_SOCK", "XDG_RUNTIME_DIR", "DISPLAY", "WAYLAND_DISPLAY"]) expect(argv).toContain(`--unsetenv ${name}`);
		expect(argv).not.toContain("--clearenv");
		expect(argv).not.toContain("--unsetenv PATH");
	});

	it("mounts system folders read-only, recreating merged-/usr links, and skips what is missing", () => {
		const m = mounts(args(policy({})));
		expect(m).toContainEqual(["--ro-bind-try", "/usr", "/usr"]);
		expect(m).toContainEqual(["--symlink", "usr/bin", "/bin"]);
		expect(m).toContainEqual(["--symlink", "usr/lib", "/lib"]);
		// Not a link inside, where /run is not mounted: bound through it.
		expect(m).toContainEqual(["--ro-bind-try", "/etc/resolv.conf", "/etc/resolv.conf"]);
		expect(m).toContainEqual(["--ro-bind-try", "/etc/passwd", "/etc/passwd"]);
		expect(m.some((entry) => entry.includes("/lib64") || entry.includes("/etc/shadow"))).toBe(false);
	});

	it("binds read grants read-only and read-write grants read-write, parents first", () => {
		const p = policy({ grants: [{ path: `${HOME}/code/app`, write: true }, { path: `${HOME}/code`, write: false }] });
		const m = mounts(args(p));
		const parent = at(m, ["--ro-bind-try", `${HOME}/code`, `${HOME}/code`]);
		const child = at(m, ["--bind-try", `${HOME}/code/app`, `${HOME}/code/app`]);
		expect(parent).toBeGreaterThanOrEqual(0);
		expect(child).toBeGreaterThan(parent);
		expect(at(m, ["--ro-bind-try", "/usr", "/usr"])).toBeLessThan(parent);
	});

	it("leaves a read-only path inside a read-write grant writable, as the file methods do", () => {
		const p = policy({ grants: [{ path: HOME, write: true }, { path: `${HOME}/code`, write: false }], toolPaths: [`${HOME}/.cargo`] });
		const m = mounts(args(p, [`${HOME}/code/pi-term/runner`]));
		expect(m).toContainEqual(["--bind-try", HOME, HOME]);
		expect(m.some((entry) => entry[0] === "--ro-bind-try" && entry[2].startsWith(`${HOME}/`))).toBe(false);
	});

	it("opens tool paths to commands, read-only or read-write", () => {
		const m = mounts(args(policy({ toolPaths: [`${HOME}/.cargo`], toolWritePaths: [`${HOME}/.codex`] })));
		expect(m).toContainEqual(["--ro-bind-try", `${HOME}/.cargo`, `${HOME}/.cargo`]);
		expect(m).toContainEqual(["--bind-try", `${HOME}/.codex`, `${HOME}/.codex`]);
	});

	it("gives the agent its own /tmp unless a grant covers it", () => {
		expect(mounts(args(policy({})))).toContainEqual(["--bind-try", "/state/sandbox/tmp", "/tmp"]);
		const granted = mounts(args(policy({ grants: [{ path: "/tmp", write: false }] })));
		expect(granted).toContainEqual(["--bind-try", "/tmp", "/tmp"]);
		expect(granted.some((entry) => entry.includes("/state/sandbox/tmp"))).toBe(false);
		// A grant inside /tmp is bound over the private one.
		const inside = mounts(args(policy({ grants: [{ path: "/tmp/work", write: true }] })));
		expect(at(inside, ["--bind-try", "/tmp/work", "/tmp/work"])).toBeGreaterThan(at(inside, ["--bind-try", "/state/sandbox/tmp", "/tmp"]));
	});

	it("masks protected paths after every bind, by type, and only those that can be seen", () => {
		const deny = [`${HOME}/.ssh`, `${HOME}/.npmrc`, `${HOME}/code/app/private`, "/srv/secret"];
		const p = policy({ grants: [{ path: HOME, write: true }, { path: `${HOME}/code/app`, write: true }], deny });
		const m = mounts(args(p));
		const lastBind = Math.max(...m.map((entry, i) => (entry[0].endsWith("bind-try") ? i : -1)));
		const ssh = at(m, ["--tmpfs", `${HOME}/.ssh`]);
		expect(ssh).toBeGreaterThan(lastBind);
		expect(m[ssh + 1]).toEqual(["--remount-ro", `${HOME}/.ssh`]);
		expect(at(m, ["--ro-bind", "/dev/null", `${HOME}/.npmrc`])).toBeGreaterThan(lastBind);
		expect(at(m, ["--tmpfs", `${HOME}/code/app/private`])).toBeGreaterThan(lastBind);
		// Outside every mount: nothing to hide.
		expect(m.some((entry) => entry.includes("/srv/secret"))).toBe(false);
	});

	it("masks a missing protected path where commands could create it, not under read-only mounts", () => {
		const deny = [`${HOME}/.aws`, `${HOME}/code/app/.env`];
		const rw = mounts(args(policy({ grants: [{ path: HOME, write: true }], deny })));
		const bind = at(rw, ["--bind-try", HOME, HOME]);
		expect(at(rw, ["--tmpfs", `${HOME}/.aws`])).toBeGreaterThan(bind);
		expect(at(rw, ["--tmpfs", `${HOME}/code/app/.env`])).toBeGreaterThan(bind);
		// One the runner could not create as a placeholder, commands cannot create either; bubblewrap could not mask it.
		const uncreatable = bwrapArgs(policy({ grants: [{ path: HOME, write: true }], deny }), { tmp: "/t", kind, uncreatable: new Set([`${HOME}/.aws`]) });
		expect(mounts(uncreatable).some((entry) => entry.includes(`${HOME}/.aws`))).toBe(false);
		const ro = mounts(args(policy({ grants: [{ path: HOME, write: false }], deny })));
		expect(ro.some((entry) => entry.includes(`${HOME}/.aws`))).toBe(false);
		// Root's folders and the temp dirs: bubblewrap could not create the mount point, or would leave it in /tmp.
		const root = mounts(args(policy({ grants: [{ path: "/", write: true }, { path: "/tmp", write: true }], deny: ["/run/docker.sock", "/tmp/.X11-unix"] })));
		expect(root.some((entry) => entry.includes("/run/docker.sock") || entry.includes("/tmp/.X11-unix"))).toBe(false);
	});

	it("keeps a grant of / from reaching the runtime sockets, the host's /tmp, /proc or /dev", () => {
		const runtime = linuxRuntimeDeny(1000, "/run/user/1000");
		const present = (path: string): PathKind => (path === "/run/user/1000" || path === "/tmp/.X11-unix" ? "dir" : kind(path));
		const argv = bwrapArgs(policy({ grants: [{ path: "/", write: false }], deny: runtime }), { tmp: "/state/sandbox/tmp", kind: present });
		const m = mounts(argv);
		const root = at(m, ["--ro-bind-try", "/", "/"]);
		expect(root).toBeGreaterThanOrEqual(0);
		// System folders are already in it; binding them again would need mount points in a read-only root.
		expect(m.filter((entry) => entry[0] === "--ro-bind-try").map((entry) => entry[2])).toEqual(["/"]);
		expect(at(m, ["--tmpfs", "/run/user/1000"])).toBeGreaterThan(root);
		expect(at(m, ["--bind-try", "/state/sandbox/tmp", "/tmp"])).toBeGreaterThan(root);
		expect(at(m, ["--tmpfs", "/tmp/.X11-unix"])).toBeGreaterThan(at(m, ["--bind-try", "/state/sandbox/tmp", "/tmp"]));
		const bindIndex = argv.indexOf("--ro-bind-try");
		expect(argv.indexOf("--proc")).toBeGreaterThan(bindIndex);
		expect(argv.indexOf("--proc")).toBeGreaterThan(argv.lastIndexOf("--bind-try"));
		expect(argv.indexOf("--proc")).toBeLessThan(argv.indexOf("--tmpfs"));
	});

	it("masks only the outermost of nested protected paths", () => {
		const p = policy({ grants: [{ path: HOME, write: false }], deny: [`${HOME}/.config/gcloud`, `${HOME}/.config`] });
		const m = mounts(args(p));
		expect(m).toContainEqual(["--tmpfs", `${HOME}/.config`]);
		expect(m.some((entry) => entry.includes(`${HOME}/.config/gcloud`))).toBe(false);
	});

	it("pins folders holding a protected path, so it cannot be moved out from under its rule", () => {
		const p = policy({ grants: [{ path: `${HOME}/code`, write: true }], deny: [`${HOME}/code/app/private`] });
		const m = mounts(args(p));
		const holder = at(m, ["--bind-try", `${HOME}/code/app`, `${HOME}/code/app`]);
		expect(holder).toBeGreaterThan(at(m, ["--bind-try", `${HOME}/code`, `${HOME}/code`]));
		expect(holder).toBeLessThan(at(m, ["--tmpfs", `${HOME}/code/app/private`]));
		// Read-only folders need no pin.
		const readOnly = mounts(args(policy({ grants: [{ path: `${HOME}/code`, write: false }], deny: [`${HOME}/code/app/private`] })));
		expect(readOnly.some((entry) => entry[2] === `${HOME}/code/app`)).toBe(false);
	});

	it("ignores the keychain, and sets the working directory when asked", () => {
		const p = policy({ grants: [{ path: HOME, write: false }], keychain: `${HOME}/Library/Keychains` });
		expect(args(p).join(" ")).not.toContain("Keychains");
		expect(args(p)).not.toContain("--chdir");
		expect(bwrapArgs(p, { tmp: "/t", kind, chdir: "/" }).slice(-2)).toEqual(["--chdir", "/"]);
	});

	it("protects Linux credential stores on Linux only, and macOS's on macOS only", () => {
		expect(builtInDeny("/state", "linux")).toEqual(expect.arrayContaining(["~/.local/share/keyrings", "~/.password-store", "~/.config/.wrangler", "~/.ssh", "~/.pi", "/state"]));
		expect(builtInDeny("/state", "linux")).not.toContain("~/Library/Keychains");
		expect(builtInDeny("/state", "linux")).not.toContain("~/Library/Preferences/.wrangler");
		expect(builtInDeny("/state", "darwin")).not.toContain("~/.password-store");
		expect(builtInDeny("/state", "darwin")).toEqual(expect.arrayContaining(["~/Library/Keychains", "~/Library/Preferences/.wrangler"]));
	});

	it("protects the user's runtime folder and the daemons' sockets", () => {
		expect(linuxRuntimeDeny(1000, undefined)).toEqual(expect.arrayContaining(["/run/user/1000", "/run/dbus", "/var/run/docker.sock", "/run/systemd/private", "/tmp/.X11-unix"]));
		expect(linuxRuntimeDeny(1000, "/run/user/1000").filter((path) => path === "/run/user/1000")).toHaveLength(1);
		expect(linuxRuntimeDeny(1000, "/xdg/1000")).toContain("/xdg/1000");
	});

	it("names placeholders for missing always-denied paths commands could see", () => {
		const builtIn = [`${HOME}/.ssh`, `${HOME}/.aws`, `${HOME}/.netrc`, `${HOME}/.config/gh`, "/state", "/run/user/1000"];
		const user = [`${HOME}/proj/secret`, `${HOME}/proj/secrets.env`];
		const deny = [...builtIn, ...user];
		expect(denyPlaceholders(policy({ grants: [{ path: HOME, write: false }], deny }), builtIn, HOME, kind)).toEqual([
			{ path: `${HOME}/.aws`, file: false },
			{ path: `${HOME}/.netrc`, file: true },
			{ path: `${HOME}/.config/gh`, file: false },
		]);
		// Nothing granted covers them: nothing to create.
		expect(denyPlaceholders(policy({ grants: [{ path: `${HOME}/code`, write: true }], deny }), builtIn, HOME, kind)).toEqual([]);
	});

	it("names placeholders for missing deny paths commands could create, with their parents", () => {
		const deny = [`${HOME}/proj/secret`, `${HOME}/proj/secrets.env`, "/tmp/x", "/run/docker.sock", "/srv/secret"];
		const p = policy({ grants: [{ path: HOME, write: true }, { path: "/", write: true }, { path: "/tmp", write: true }], deny });
		expect(denyPlaceholders(p, [], HOME, kind)).toEqual([
			{ path: `${HOME}/proj/secret`, file: false },
			{ path: `${HOME}/proj/secrets.env`, file: true },
			{ path: "/srv/secret", file: false },
		]);
		// Under read-only grants commands cannot create them.
		expect(denyPlaceholders(policy({ grants: [{ path: HOME, write: false }], deny }), [], HOME, kind)).toEqual([]);
	});
});

describe("the runner's read-only folders", () => {
	const data = `${HOME}/.local/share/pi-term`;
	const local: Record<string, PathKind> = { ...files, [`${HOME}/.local`]: "dir", [`${HOME}/.local/share`]: "dir", [data]: "dir" };
	const has = (path: string): PathKind => local[path] ?? "missing";

	it("binds one inside a read-write grant read-only over itself, after the binds, and pins the folders holding it", () => {
		const p = policy({ grants: [{ path: HOME, write: true }], readOnly: [data] });
		const m = mounts(bwrapArgs(p, { tmp: "/t", kind: has }));
		const kept = at(m, ["--ro-bind", data, data]);
		expect(kept).toBeGreaterThan(at(m, ["--bind-try", HOME, HOME]));
		for (const holder of [`${HOME}/.local`, `${HOME}/.local/share`]) {
			expect(at(m, ["--bind-try", holder, holder])).toBeGreaterThanOrEqual(0);
			expect(at(m, ["--bind-try", holder, holder])).toBeLessThan(kept);
		}
		// Even a read-write grant inside it stays read-only: the bind over the folder comes after.
		const inside = mounts(bwrapArgs(policy({ grants: [{ path: HOME, write: true }, { path: `${data}/browser`, write: true }], readOnly: [data] }), { tmp: "/t", kind: has }));
		expect(at(inside, ["--ro-bind", data, data])).toBeGreaterThan(at(inside, ["--bind-try", `${data}/browser`, `${data}/browser`]));
	});

	it("binds a read-write grant inside one read-only, whatever covers the folder itself", () => {
		const nested: Record<string, PathKind> = { ...local, [`${data}/browser`]: "dir" };
		const look = (path: string): PathKind => nested[path] ?? "missing";
		for (const grants of [[{ path: HOME, write: false }, { path: `${data}/browser`, write: true }], [{ path: `${data}/browser`, write: true }]]) {
			const m = mounts(bwrapArgs(policy({ grants, readOnly: [data] }), { tmp: "/t", kind: look }));
			expect(at(m, ["--ro-bind", `${data}/browser`, `${data}/browser`])).toBeGreaterThan(at(m, ["--bind-try", `${data}/browser`, `${data}/browser`]));
			// Not the folder itself, which no grant shows here or only a read-only one does.
			expect(m.some((entry) => entry[0] === "--ro-bind" && entry[2] === data)).toBe(false);
		}
	});

	it("pins the folders holding a symlinked one, which cannot be mounted over", () => {
		const linked: Record<string, PathKind> = { ...local, [data]: { symlink: "/elsewhere" } };
		const m = mounts(bwrapArgs(policy({ grants: [{ path: HOME, write: true }], readOnly: [data] }), { tmp: "/t", kind: (path) => linked[path] ?? "missing" }));
		expect(m).toContainEqual(["--bind-try", `${HOME}/.local/share`, `${HOME}/.local/share`]);
		expect(m).toContainEqual(["--bind-try", `${HOME}/.local`, `${HOME}/.local`]);
		expect(m.some((entry) => entry[2] === data)).toBe(false);
	});

	it("leaves one under read-only grants, or outside every grant, as it is", () => {
		for (const grants of [[{ path: HOME, write: false }], [{ path: `${HOME}/code`, write: true }]]) {
			const m = mounts(bwrapArgs(policy({ grants, readOnly: [data] }), { tmp: "/t", kind: has }));
			expect(m.some((entry) => entry[0] === "--ro-bind" && entry[2] === data)).toBe(false);
			expect(m.some((entry) => entry[2] === `${HOME}/.local/share`)).toBe(false);
		}
	});

	it("is created as a placeholder when missing where commands could create it, and not bound until it is there", () => {
		expect(denyPlaceholders(policy({ grants: [{ path: HOME, write: true }], readOnly: [data] }), [], HOME, kind)).toEqual([{ path: data, file: false }]);
		expect(denyPlaceholders(policy({ grants: [{ path: HOME, write: false }], readOnly: [data] }), [], HOME, kind)).toEqual([]);
		const m = mounts(bwrapArgs(policy({ grants: [{ path: HOME, write: true }], readOnly: [data] }), { tmp: "/t", kind }));
		expect(m.some((entry) => entry[2] === data)).toBe(false);
	});
});

describe("the commands' network through pasta", () => {
	/** The arguments as one line, to look for a flag with its value. */
	const flags = (argv: string[]) => argv.join(" ");

	it("forwards no port in either direction, maps nothing to the host's loopback, and forwards DNS", () => {
		const argv = flags(pastaArgs(["--no-map-gw"]));
		for (const flag of ["--tcp-ports none", "--udp-ports none", "--tcp-ns none", "--udp-ns none", "--no-map-gw", `--dns-forward ${PASTA_DNS}`, "--config-net", "--foreground", "--quiet"]) {
			expect(argv).toContain(flag);
		}
		expect(argv).toContain("--log-file /dev/null");
		expect(argv).not.toMatch(/auto/);
	});

	it("lets commands reach only the host loopback ports it is given", () => {
		const argv = flags(pastaArgs(["--no-map-gw"], [40123, 40124]));
		expect(argv).toContain("--tcp-ns 40123,40124");
		expect(argv).toContain("--udp-ns none");
		expect(argv).toContain("--tcp-ports none");
	});

	it("picks the loopback flag the installed pasta knows", () => {
		// Debian 12 (git20230309) and Ubuntu 24.04 (git20240220) have only --no-map-gw; Debian 13 (git20250503) has both.
		expect(pastaLoopback("  --no-map-gw\t\tDon't map gateway address to host\n")).toEqual(["--no-map-gw"]);
		expect(pastaLoopback("  --map-host-loopback ADDR\tTranslate ADDR to refer to host\n  --no-map-gw\n")).toEqual(["--map-host-loopback", "none"]);
	});

	it("points commands' DNS at pasta's forwarder, keeping the host's search domains and options", () => {
		const host = "# This is /run/systemd/resolve/stub-resolv.conf\nnameserver 127.0.0.53\noptions edns0 trust-ad\nsearch corp.example lan\n";
		expect(sandboxResolvConf(host)).toBe(`nameserver ${PASTA_DNS}\noptions edns0 trust-ad\nsearch corp.example lan\n`);
		expect(sandboxResolvConf("nameserver 192.168.1.1\nnameserver 8.8.8.8\ndomain home\n")).toBe(`nameserver ${PASTA_DNS}\ndomain home\n`);
		expect(sandboxResolvConf(undefined)).toBe(`nameserver ${PASTA_DNS}\n`);
	});

	it("runs bubblewrap inside pasta, with pasta's messages kept out of the command's output", () => {
		const network = { ok: true as const, pasta: "/usr/bin/pasta", before: ["/usr/bin/setpriv", "--pdeathsig", "KILL"], loopback: ["--no-map-gw"], through: [] };
		const line = shellCommand("/usr/bin/bwrap", ["--unshare-pid"], network, [40123]);
		// Dies with the runner, as bubblewrap would on its own.
		expect(line).toMatch(/^exec 2>\/dev\/null '\/usr\/bin\/setpriv' '--pdeathsig' 'KILL' '\/usr\/bin\/pasta' /);
		expect(line).toContain("'--tcp-ns' '40123'");
		expect(line).toContain(`'--' '/bin/sh' '-c' 'exec "$@" 2>&1' 'sh' '/usr/bin/bwrap' '--unshare-pid' --chdir "$(pwd -P)" -- /bin/bash "$@"`);
		// Builds that give the command a PID namespace get /proc remounted before bubblewrap.
		const old = shellCommand("/usr/bin/bwrap", [], { ...network, through: ["/usr/bin/unshare", "--mount", "--mount-proc"] });
		expect(old).toContain(`'sh' '/usr/bin/unshare' '--mount' '--mount-proc' '/usr/bin/bwrap' --chdir`);
	});

	it("runs bubblewrap alone, with no network, without pasta", () => {
		expect(shellCommand("/usr/bin/bwrap", ["--unshare-net"], { ok: false, reason: "no network" })).toBe(`exec '/usr/bin/bwrap' '--unshare-net' --chdir "$(pwd -P)" -- /bin/bash "$@"`);
	});

	it("explains why pasta cannot run, with the AppArmor fix where that is the cause", () => {
		const stderr = "Failed to send 55 bytes to syslog\nFailed to set up tap device in namespace\n";
		expect(pastaFailure(stderr, () => undefined)).toBe("no network for commands: pasta cannot run them in a network namespace here: Failed to set up tap device in namespace");
		const apparmor = pastaFailure(stderr, (name) => (name === "kernel/apparmor_restrict_unprivileged_userns" ? "1" : undefined));
		expect(apparmor).toContain("profile pasta /usr/bin/pasta flags=(unconfined)");
		expect(apparmor).toContain("userns");
	});
});

describe("probing pasta without util-linux", () => {
	// findProgram also looks in /usr/bin, so these run only where util-linux is not installed there (macOS).
	const bin = (names: string[]) => {
		const dir = mkdtempSync(join(tmpdir(), "pi-term-bin-"));
		for (const name of names) writeFileSync(join(dir, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		return dir;
	};
	const empty = policy({});

	it.skipIf(existsSync("/usr/bin/setpriv"))("gives commands no network without setpriv, as pasta would outlive the runner", () => {
		const dir = bin(["pasta", "setsid"]);
		try {
			expect(probePasta("/bin/false", empty, dir)).toEqual({ ok: false, reason: expect.stringContaining("setpriv (util-linux) is missing") });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.skipIf(existsSync("/usr/bin/setsid"))("gives commands no network without setsid, rather than probing pasta unprotected", () => {
		const dir = bin(["pasta", "setpriv"]);
		try {
			expect(probePasta("/bin/false", empty, dir)).toEqual({ ok: false, reason: expect.stringContaining("setsid (util-linux) is missing") });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("reloading when a protected path appears", () => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	let dir: string | undefined;
	afterEach(() => {
		Object.defineProperty(process, "platform", platform);
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	it("reloads on Linux, where bubblewrap masks only what is there", () => {
		dir = mkdtempSync(join(tmpdir(), "bwrap-stamp-"));
		const secret = join(dir, "ref", "secret");
		mkdirSync(join(dir, "ref"));
		const file = join(dir, "access.jsonc");
		writeFileSync(file, JSON.stringify({ folders: [{ path: join(dir, "ref"), access: "read" }], deny: [secret] }));
		Object.defineProperty(process, "platform", { ...platform, value: "linux" });
		const access = new AccessControl(file, join(dir, "state"));
		access.policy();
		const generation = access.generation;
		access.policy();
		expect(access.generation).toBe(generation);
		mkdirSync(secret);
		access.policy();
		expect(access.generation).toBe(generation + 1);
	});
});

describe("bubblewrap failures", () => {
	const sysctls = (values: Record<string, string>) => (name: string) => values[name];

	it("says how to install it when it is missing", () => {
		expect(bwrapFailure(undefined, sysctls({}))).toMatch(/apt install bubblewrap.*dnf install bubblewrap/);
	});

	it("explains Ubuntu's AppArmor restriction on user namespaces", () => {
		const reason = bwrapFailure("bwrap: setting up uid map: Permission denied\n", sysctls({ "kernel/apparmor_restrict_unprivileged_userns": "1" }));
		expect(reason).toContain("kernel.apparmor_restrict_unprivileged_userns=1");
		expect(reason).toContain("/usr/share/apparmor/extra-profiles/bwrap-userns-restrict");
		expect(reason).toContain("for every program");
		expect(reason).not.toContain("for bwrap alone");
	});

	it("names other kernel settings that turn user namespaces off", () => {
		const stderr = "bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces";
		expect(bwrapFailure(stderr, sysctls({ "kernel/unprivileged_userns_clone": "0" }))).toContain("unprivileged_userns_clone=1");
		expect(bwrapFailure(stderr, sysctls({ "user/max_user_namespaces": "0" }))).toContain("max_user_namespaces");
	});

	it("passes anything else on as bubblewrap said it", () => {
		expect(bwrapFailure("bwrap: Can't mount proc on /newroot/proc: Operation not permitted\nmore", sysctls({}))).toBe(
			"bubblewrap cannot start a sandbox here: bwrap: Can't mount proc on /newroot/proc: Operation not permitted",
		);
	});
});
