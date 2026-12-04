import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	AccessControl,
	type AccessPolicy,
	builtInDeny,
	bwrapArgs,
	canonical,
	bwrapFailure,
	denial,
	denyPlaceholders,
	findBwrap,
	LOADER_SCRUB,
	linuxRuntimeDeny,
	PASTA_DNS,
	type PathKind,
	pastaArgs,
	pastaFailure,
	pastaLoopback,
	probeBubblewrap,
	probeKey,
	probePasta,
	probeSandbox,
	sandboxResolvConf,
	policyFrom,
	reaches,
	sandboxUnavailable,
	shellCommand,
	stateFolderProblem,
	toolCandidates,
	windowsDriveWarnings,
	WSL1_UNSUPPORTED,
	WSL_DENY,
	wslDeny,
	wslDriveStamp,
} from "./access.ts";
import { type HostPlatform, windowsDrives } from "./platform.ts";
import { sandboxReport } from "./sandbox-probe.ts";
import { vsockFilter } from "./seccomp.ts";

// The folders these tests make stand in for root's (`findProgram`) and the runner's own, which no one else may write:
// under a umask of 002 (Ubuntu's, for a user private group) they would be group-writable, and refused.
process.umask(0o022);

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

	it("binds a narrower read grant inside a read-write grant read-only, while leaving tool and helper read paths to the parent", () => {
		const p = policy({ grants: [{ path: HOME, write: true }, { path: `${HOME}/code`, write: false }], toolPaths: [`${HOME}/.cargo`] });
		const m = mounts(args(p, [`${HOME}/code/pi-term/runner`]));
		const parent = at(m, ["--bind-try", HOME, HOME]);
		const ro = at(m, ["--ro-bind-try", `${HOME}/code`, `${HOME}/code`]);
		expect(parent).toBeGreaterThanOrEqual(0);
		expect(ro).toBeGreaterThan(parent);
		expect(m.some((entry) => entry[0] === "--ro-bind-try" && (entry[2] === `${HOME}/.cargo` || entry[2] === `${HOME}/code/pi-term/runner`))).toBe(false);
	});

	it("preserves nested read-only grants when pinning masks or deeper read-write grants inside them", () => {
		const p = policy({
			grants: [
				{ path: HOME, write: true },
				{ path: `${HOME}/code`, write: false },
				{ path: `${HOME}/code/app`, write: true },
			],
			deny: [`${HOME}/code/app/private`, `${HOME}/code/secret`, `${HOME}/code/missing-secret`],
		});
		const m = mounts(bwrapArgs(p, { tmp: "/state/sandbox/tmp", kind: (path) => (path === `${HOME}/code/secret` ? "dir" : kind(path)) }));
		const parent = at(m, ["--bind-try", HOME, HOME]);
		const ro = at(m, ["--ro-bind-try", `${HOME}/code`, `${HOME}/code`]);
		const rw = at(m, ["--bind-try", `${HOME}/code/app`, `${HOME}/code/app`]);
		expect(parent).toBeGreaterThanOrEqual(0);
		expect(ro).toBeGreaterThan(parent);
		expect(rw).toBeGreaterThan(ro);
		expect(m).not.toContainEqual(["--bind-try", `${HOME}/code`, `${HOME}/code`]);
		expect(at(m, ["--tmpfs", `${HOME}/code/app/private`])).toBeGreaterThan(rw);
		expect(at(m, ["--tmpfs", `${HOME}/code/secret`])).toBeGreaterThan(ro);
		expect(m.some((entry) => entry.includes(`${HOME}/code/missing-secret`))).toBe(false);
	});

	it("masks a missing nested read-only child under a writable parent and names it as a placeholder", () => {
		const p = policy({
			grants: [
				{ path: HOME, write: true },
				{ path: `${HOME}/locked-missing`, write: false },
			],
		});
		const m = mounts(args(p));
		const parent = at(m, ["--bind-try", HOME, HOME]);
		const masked = at(m, ["--tmpfs", `${HOME}/locked-missing`]);
		const remount = at(m, ["--remount-ro", `${HOME}/locked-missing`]);
		expect(parent).toBeGreaterThanOrEqual(0);
		expect(masked).toBeGreaterThan(parent);
		expect(remount).toBeGreaterThan(masked);
		// Uncreatable missing read-only paths are skipped (commands cannot create them either).
		const uncreatable = mounts(bwrapArgs(p, { tmp: "/state/sandbox/tmp", kind, uncreatable: new Set([`${HOME}/locked-missing`]) }));
		expect(uncreatable.some((entry) => entry.includes(`${HOME}/locked-missing`))).toBe(false);
		// denyPlaceholders creates a directory placeholder for missing nested read-only grants under writable parents.
		expect(denyPlaceholders(p, [], HOME, kind)).toContainEqual({ path: `${HOME}/locked-missing`, file: false });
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
		// The narrow profile from the pi-term-sandbox package, never an unconfined one any program could use through pasta.
		expect(apparmor).toContain("install the pi-term-sandbox package");
		expect(apparmor).toContain("/usr/bin/pasta");
		expect(apparmor).not.toContain("flags=(unconfined)");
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
	/** The stubs stand in for root's programs, which `findProgram` would take. */
	const inDir = (dir: string) => (name: string) => (existsSync(join(dir, name)) ? join(dir, name) : undefined);

	it("gives commands no network without setpriv, as pasta would outlive the runner", () => {
		const dir = bin(["pasta", "setsid"]);
		try {
			expect(probePasta("/bin/false", empty, dir, undefined, join(dir, "pasta"), inDir(dir))).toEqual({ ok: false, reason: expect.stringContaining("setpriv (util-linux) is missing") });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("gives commands no network without setsid, rather than probing pasta unprotected", () => {
		const dir = bin(["pasta", "setpriv"]);
		try {
			expect(probePasta("/bin/false", empty, dir, undefined, join(dir, "pasta"), inDir(dir))).toEqual({ ok: false, reason: expect.stringContaining("setsid (util-linux) is missing") });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("starts pasta with PATH alone: none of the runner's LD_* reaches it, or the bubblewrap it starts", () => {
		const dir = bin(["setpriv"]);
		const seen = join(dir, "env");
		// setsid runs its command as the probe asks; this one records what it was given instead.
		writeFileSync(join(dir, "setsid"), `#!/bin/sh\nenv > '${seen}'\nexit 1\n`, { mode: 0o755 });
		writeFileSync(join(dir, "pasta"), `#!/bin/sh\nenv >> '${seen}.help'\nexit 0\n`, { mode: 0o755 });
		const saved = { ...process.env };
		Object.assign(process.env, { LD_PRELOAD: "/tmp/evil.so", LD_LIBRARY_PATH: "/tmp/evil", GCONV_PATH: "/tmp/evil" });
		try {
			probePasta("/bin/false", empty, dir, undefined, join(dir, "pasta"), inDir(dir));
			for (const file of [seen, `${seen}.help`]) {
				const names = readFileSync(file, "utf8").split("\n").map((line) => line.split("=")[0]).filter(Boolean);
				expect(names.filter((name) => !["PWD", "SHLVL", "_", "OLDPWD"].includes(name))).toEqual(["PATH"]);
			}
		} finally {
			for (const key of ["LD_PRELOAD", "LD_LIBRARY_PATH", "GCONV_PATH"]) delete process.env[key];
			Object.assign(process.env, saved);
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("install.sh's probe (runner/sandbox-probe.ts)", () => {
	let dir: string | undefined;
	afterEach(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	it("reports when the repo is reached through a symlinked folder, as install.sh's logical pwd gives it", () => {
		dir = mkdtempSync(join(tmpdir(), "pi-term-probe-main-"));
		symlinkSync(import.meta.dirname, join(dir, "runner"));
		mkdirSync(join(dir, "state"));
		const ran = spawnSync(process.execPath, [join(dir, "runner", "sandbox-probe.ts"), join(dir, "state")], { encoding: "utf8", timeout: 60_000 });
		expect(ran.status, ran.stderr).toBe(0);
		expect(ran.stdout).toMatch(/^bwrap(_error)?=./);
	});

	it("reports what the runner checks before it probes: a state folder someone else could change is no sandbox", () => {
		dir = mkdtempSync(join(tmpdir(), "pi-term-probe-state-"));
		const state = join(dir, "config", "pi-term");
		mkdirSync(join(state, "sandbox"), { recursive: true });
		chmodSync(join(dir, "config"), 0o777);
		const working = { bwrap: () => ({ ok: true }) as const };
		const report = sandboxReport(state, { run: working, owners: [process.getuid?.() ?? 0, 0] });
		expect(report).toEqual([expect.stringMatching(/^bwrap_error=.* is writable by other users, so someone else could replace the shell wrapper/)]);
	});
});

describe("the shell wrapper's environment before pasta", () => {
	it("unsets every exported LD_* variable, GCONV_PATH and GLIBC_TUNABLES, and nothing else; the access config's, exported after it, stay", () => {
		const script = `${LOADER_SCRUB}export LD_LIBRARY_PATH='/opt/mine'\nenv; printf 'args:%s|' "$@"`;
		const env = { PATH: "/usr/bin:/bin", LD_PRELOAD: "/tmp/evil.so", LD_AUDIT: "/tmp/a.so", LD_NEW_THING: "1", GCONV_PATH: "/tmp/g", GLIBC_TUNABLES: "x", KEEP: "1", MULTI: "a\nexport LD_FAKE=1" };
		// sh, as pi runs the wrapper, and bash outside POSIX mode, whose `export -p` says `declare -x`.
		for (const shell of ["/bin/sh", "bash"]) {
			const ran = spawnSync(shell, ["-c", script, "sh", "one", "two *"], { env, encoding: "utf8" });
			const names = ran.stdout.split("\n").map((line) => line.split("=")[0]);
			for (const gone of ["LD_PRELOAD", "LD_AUDIT", "LD_NEW_THING", "GCONV_PATH", "GLIBC_TUNABLES"]) expect(names, shell).not.toContain(gone);
			expect(ran.stdout).toContain("KEEP=1");
			expect(ran.stdout).toContain("LD_LIBRARY_PATH=/opt/mine");
			// Globbing and word splitting are back as they were for what follows.
			expect(ran.stdout).toContain("args:one|args:two *|");
		}
	});

	it("goes on when a line of a multi-line value looks like a variable with no name of its own: dash ends on such an unset", () => {
		const env = { PATH: "/usr/bin:/bin", LD_PRELOAD: "/tmp/evil.so", NOTES: "build notes\nLD_FLAGS += -static\nLD_ a=b" };
		// dash is sh on Debian and Ubuntu (and is there on macOS); the others where it is not.
		for (const shell of ["/bin/dash", "/bin/sh", "bash"].filter((sh) => sh === "bash" || existsSync(sh))) {
			const ran = spawnSync(shell, ["-c", `${LOADER_SCRUB}env; echo reached`], { env, encoding: "utf8" });
			expect(ran.status, `${shell}: ${ran.stderr}`).toBe(0);
			expect(ran.stderr, shell).not.toContain("unset");
			expect(ran.stdout, shell).toContain("reached");
			expect(ran.stdout.split("\n").map((line) => line.split("=")[0]), shell).not.toContain("LD_PRELOAD");
			expect(ran.stdout, shell).toContain("LD_FLAGS += -static");
		}
	});
});

describe("the probe's cache", () => {
	it("probes again when the folders commands may write change, the temp dirs included, or on WSL where the drives are", () => {
		const wslAt = (drives: string[]) => ({ version: 2 as const, interop: true, systemd: { configured: true, running: true }, automountRoot: "/mnt", roots: ["/mnt"], drives });
		const base = policy({ wsl: wslAt(["/mnt/c"]) } as Partial<AccessPolicy>);
		expect(probeKey(base)).toBe(probeKey(policy({ wsl: wslAt(["/mnt/c"]) } as Partial<AccessPolicy>)));
		// An external volume mounted as DrvFs since: the launcher found before may now be on it.
		expect(probeKey(policy({ wsl: wslAt(["/mnt/c", "/media/tools"]) } as Partial<AccessPolicy>))).not.toBe(probeKey(base));
		expect(probeKey(policy({ wsl: { ...wslAt(["/mnt/c"]), automountRoot: "/win" } } as Partial<AccessPolicy>))).not.toBe(probeKey(base));
		expect(probeKey(policy({ scratch: ["/tmp", "/var/tmp"] }))).not.toBe(probeKey(policy({})));
		expect(probeKey(policy({ grants: [{ path: "/home/u/bin", write: true }] }))).not.toBe(probeKey(policy({})));
	});
});

describe("the folder the shell wrapper is in", () => {
	let dir: string;
	afterEach(() => {
		chmodSync(dir, 0o700);
		rmSync(dir, { recursive: true, force: true });
	});

	it("must be one no one else can change, at its real path and where a symlink on the way is, and not on a Windows drive", () => {
		dir = mkdtempSync(join(tmpdir(), "pi-term-state-"));
		const real = realpathSync.native(dir);
		const state = join(dir, "config/pi-term");
		mkdirSync(join(state, "sandbox"), { recursive: true, mode: 0o700 });
		chmodSync(join(dir, "config"), 0o755);
		expect(stateFolderProblem(state)).toBeUndefined();
		chmodSync(join(dir, "config"), 0o777);
		expect(stateFolderProblem(state)).toContain(`${join(real, "config")} is writable by other users, so someone else could replace the shell wrapper`);
		chmodSync(join(dir, "config"), 0o755);
		chmodSync(join(state, "sandbox"), 0o755);
		expect(stateFolderProblem(state)).toBeUndefined();
		chmodSync(join(state, "sandbox"), 0o775);
		expect(stateFolderProblem(state, { privateGroup: true })).toContain(`${join(real, "config/pi-term/sandbox")} is writable by other users`);
		chmodSync(join(state, "sandbox"), 0o700);
		// A symlinked state folder: its target's folders, and the folder holding the link.
		const linked = join(dir, "linked");
		mkdirSync(linked, { mode: 0o755 });
		symlinkSync(state, join(linked, "pi-term"));
		expect(stateFolderProblem(join(linked, "pi-term"))).toBeUndefined();
		chmodSync(linked, 0o777);
		expect(stateFolderProblem(join(linked, "pi-term"))).toContain(`${join(real, "linked")} is writable by other users`);
		chmodSync(linked, 0o755);
		expect(stateFolderProblem(join(linked, "pi-term"), { wsl: { drives: [join(real, "config")], automountRoot: "/nowhere" } })).toContain(`${join(real, "config")} is on a Windows drive`);
		// Not made yet: the runner makes it, as its own.
		expect(stateFolderProblem(join(dir, "fresh"))).toBeUndefined();
	});
});

describe("finding the sandbox's programs on WSL", () => {
	let dir: string | undefined;
	afterEach(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	it("never takes one from a Windows drive, by its real path: DrvFs marks every file there executable", () => {
		dir = mkdtempSync(join(tmpdir(), "pi-term-launchers-"));
		for (const sub of ["win", "link", "linux"]) mkdirSync(join(dir, sub));
		for (const sub of ["win", "linux"]) writeFileSync(join(dir, sub, "bwrap"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		symlinkSync(join(dir, "win", "bwrap"), join(dir, "link", "bwrap"));
		const onWsl = { drives: [canonical(join(dir, "win"))], automountRoot: "/nowhere" };
		const path = ["win", "link", "linux"].map((sub) => join(dir!, sub)).join(":");
		const owners = [process.getuid?.() ?? 0, 0];
		expect(findBwrap(path, undefined, undefined, [], owners)).toBe(join(dir, "win", "bwrap"));
		expect(findBwrap(path, onWsl, undefined, [], owners)).toBe(join(dir, "linux", "bwrap"));
	});

	it("nor through a link on a Windows drive that leads to a Linux file: the link could be re-pointed after the probe", () => {
		dir = mkdtempSync(join(tmpdir(), "pi-term-launchers-"));
		for (const sub of ["win", "linux"]) mkdirSync(join(dir, sub));
		writeFileSync(join(dir, "linux", "bwrap"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		symlinkSync(join(dir, "linux", "bwrap"), join(dir, "win", "bwrap"));
		const onWsl = { drives: [canonical(join(dir, "win"))], automountRoot: "/nowhere" };
		const owners = [process.getuid?.() ?? 0, 0];
		expect(findBwrap(join(dir, "win"), onWsl, "/", [], owners)).toBe(existsSync("/usr/bin/bwrap") ? "/usr/bin/bwrap" : undefined);
		expect(findBwrap(`${join(dir, "win")}:${join(dir, "linux")}`, onWsl, "/", [], owners)).toBe(join(dir, "linux", "bwrap"));
	});

	it.skipIf(existsSync("/usr/bin/pasta"))("gives commands no network when pasta is only on a Windows drive, rather than probing it", () => {
		dir = mkdtempSync(join(tmpdir(), "pi-term-launchers-"));
		for (const name of ["pasta", "setpriv", "setsid"]) writeFileSync(join(dir, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		const onWsl = { drives: [canonical(dir)], automountRoot: "/nowhere" };
		expect(probePasta("/bin/false", policy({}), dir, onWsl)).toEqual({ ok: false, reason: expect.stringContaining("install passt") });
		// The drive alone rules it out: this user's files stand in for root's (`owners`), and off WSL the same copy is taken.
		const sources = { path: dir, cwd: "/", owners: [process.getuid?.() ?? 0, 0], choice: "system" as const };
		expect(toolCandidates("pasta", sources)).toMatchObject({ candidates: [{ path: join(dir, "pasta"), origin: "system" }], refused: [] });
		expect(toolCandidates("pasta", { ...sources, wsl: onWsl })).toMatchObject({ candidates: [], refused: [`${join(dir, "pasta")}: it is on a Windows drive`] });
		// And the refusal names the copy, rather than saying there is none.
		const probe = probeSandbox({ sources: { ...sources, wsl: onWsl }, bwraps: [{ path: "/bin/true", origin: "system" }], run: { bwrap: () => ({ ok: true }) } });
		expect(probe.ok && !probe.network.ok && probe.network.reason).toContain(`the pasta on this machine is not used (${join(dir, "pasta")}: it is on a Windows drive); install passt`);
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

	it("on WSL, reloads when a drive is mounted while the policy loads: the stamp is of the drives it was built from", () => {
		dir = mkdtempSync(join(tmpdir(), "bwrap-stamp-"));
		const root = join(dir, "mnt");
		mkdirSync(root);
		const file = join(dir, "access.jsonc");
		writeFileSync(file, JSON.stringify({ folders: [{ path: join(dir, "work"), access: "read" }] }));
		Object.defineProperty(process, "platform", { ...platform, value: "linux" });
		// The first detection reads the mount table just before E: is mounted at <root>/e.
		let loads = 0;
		const detect = (): HostPlatform => {
			const drives = loads++ === 0 ? [] : [join(root, "e")];
			mkdirSync(join(root, "e"), { recursive: true });
			return { os: "wsl", wsl: { version: 2, interop: false, systemd: { configured: false, running: false }, automountRoot: root, roots: [root], drives } };
		};
		const access = new AccessControl(file, join(dir, "state"), detect);
		const generation = access.generation;
		access.policy();
		expect(access.generation).toBe(generation + 1);
		expect(access.policy().wsl?.drives).toEqual([canonical(join(root, "e"))]);
		expect(access.generation).toBe(generation + 1);
	});
});

describe("on WSL", () => {
	const wsl = { version: 2 as const, drives: ["/mnt/c", "/mnt/d"], automountRoot: "/mnt" };
	const host: HostPlatform = {
		os: "wsl",
		wsl: { ...wsl, roots: ["/mnt"], distro: "Ubuntu", interop: true, systemd: { configured: true, running: true } },
	};
	const wslFiles: Record<string, PathKind> = {
		"/init": "file",
		"/run/WSL": "dir",
		"/mnt": "dir",
		"/mnt/c": "dir",
		"/mnt/d": "dir",
		"/mnt/wsl": "dir",
		"/mnt/wslg": "dir",
		"/mnt/c/Users/u/proj": "dir",
	};
	const wslKind = (path: string): PathKind => wslFiles[path] ?? kind(path);
	const deny = [...WSL_DENY];
	const wslArgs = (grants: AccessPolicy["grants"], extra: Partial<AccessPolicy> = {}) =>
		bwrapArgs(policy({ grants, deny, wsl, ...extra }), { tmp: "/state/sandbox/tmp", kind: wslKind });

	it("denies /init, the interop sockets and the folders WSL and WSLg share, even under a grant of /; not off WSL or in a container", () => {
		const file = "/state/access.jsonc";
		const config = JSON.stringify({ folders: [{ path: "/", access: "read" }] });
		const policyOnWsl = policyFrom(config, file, "/state", host);
		for (const path of ["/init", "/run/WSL", "/mnt/wsl", "/mnt/wslg"]) expect(policyOnWsl.deny).toContain(path);
		expect(policyOnWsl.wsl).toEqual(wsl);
		expect(denial(policyOnWsl, "/run/WSL/1_interop", "read", file)).toContain("is protected");
		expect(denial(policyOnWsl, "/init", "read", file)).toContain("is protected");
		// A broken config denies everything, and still knows it is on WSL, for the commands it runs.
		const broken = policyFrom("{", file, "/state", host);
		expect(broken.deny).toContain("/run/WSL");
		expect(broken.wsl).toEqual(wsl);
		const linux = policyFrom(config, file, "/state", { os: "linux" });
		expect(linux.deny).not.toContain("/run/WSL");
		expect(linux.wsl).toBeUndefined();
		// A container is plain Linux to detection, even on a WSL 2 kernel: no WSL rules there.
		const container = policyFrom(JSON.stringify({ folders: [{ path: "/", access: "read" }], shell: "container" }), file, "/state", { os: "linux", container: true });
		expect(container.deny).not.toContain("/init");
		expect(container.wsl).toBeUndefined();
		expect(container.shell).toBe("container");
	});

	it("refuses the container shell on WSL, which would run commands unconfined with Windows open to them", () => {
		const file = "/state/access.jsonc";
		const copied = policyFrom(JSON.stringify({ folders: [{ path: "/", access: "read-write" }], shell: "container", shellUser: "agent" }), file, "/state", host);
		expect(copied.summary.error).toContain(`"shell": "container" is for the cloud's container`);
		expect(copied.grants).toEqual([]);
		expect(copied.shell).toBe("sandbox");
		expect(copied.wsl).toEqual(wsl);
		expect(copied.deny).toContain("/run/WSL");
		expect(denial(copied, "/mnt/c/Users/x", "write", file)).toContain("not accessible");
	});

	it("keeps a Windows drive from the file methods unless a grant names it or a folder on it", () => {
		const file = "/state/access.jsonc";
		const p = policy({ grants: [{ path: "/", write: false }, { path: "/mnt/c/Users/u/proj", write: true }], wsl });
		expect(denial(p, "/mnt/c/Windows/System32/cmd.exe", "read", file)).toContain("is on the Windows drive /mnt/c");
		expect(denial(p, "/mnt/d", "read", file)).toContain("is on the Windows drive /mnt/d");
		expect(denial(p, "/mnt/c/Users/u/proj/src/main.ts", "write", file)).toBeUndefined();
		expect(denial(p, "/mnt/c/Users/u/other", "read", file)).toContain("is on the Windows drive /mnt/c");
		expect(denial(p, "/home/u/code", "read", file)).toBeUndefined();
		const named = policy({ grants: [{ path: "/mnt/d", write: false }], wsl });
		expect(denial(named, "/mnt/d/photos/a.jpg", "read", file)).toBeUndefined();
		expect(denial(named, "/mnt/d/photos/a.jpg", "write", file)).toContain("read-only");
		// Off WSL, /mnt/c is a folder like any other.
		expect(denial(policy({ grants: [{ path: "/", write: false }] }), "/mnt/c/x", "read", file)).toBeUndefined();
		expect(reaches("/", "/mnt/c/x", wsl.drives)).toBe(false);
		expect(reaches("/mnt/c", "/mnt/c/x", wsl.drives)).toBe(true);
		expect(reaches("/", "/mnt/cx", wsl.drives)).toBe(true);
	});

	it("covers each drive a grant of / or /mnt would show with an empty folder, read-only after the masks", () => {
		for (const above of ["/", "/mnt"]) {
			const m = mounts(wslArgs([{ path: above, write: false }]));
			for (const drive of ["/mnt/c", "/mnt/d"]) {
				expect(at(m, ["--tmpfs", drive])).toBeGreaterThan(at(m, ["--ro-bind-try", above, above]));
				expect(at(m, ["--remount-ro", drive])).toBeGreaterThan(at(m, ["--tmpfs", "/mnt/wslg"]));
			}
			expect(m).toContainEqual(["--tmpfs", "/mnt/wsl"]);
			expect(m).toContainEqual(["--tmpfs", "/mnt/wslg"]);
		}
		// / alone also shows /init and /run/WSL, masked like any protected path.
		const root = mounts(wslArgs([{ path: "/", write: true }]));
		expect(root).toContainEqual(["--ro-bind", "/dev/null", "/init"]);
		expect(root).toContainEqual(["--tmpfs", "/run/WSL"]);
		expect(root).toContainEqual(["--remount-ro", "/mnt/c"]);
	});

	it("mounts a folder granted on a drive inside the empty folder, and a drive granted by name as it is", () => {
		const m = mounts(wslArgs([{ path: "/", write: false }, { path: "/mnt/c/Users/u/proj", write: false }]));
		const hide = at(m, ["--tmpfs", "/mnt/c"]);
		const proj = at(m, ["--ro-bind-try", "/mnt/c/Users/u/proj", "/mnt/c/Users/u/proj"]);
		// Bound although / is too, read-only: / does not reach into the drive.
		expect(proj).toBeGreaterThan(hide);
		expect(at(m, ["--remount-ro", "/mnt/c"])).toBeGreaterThan(proj);
		const named = mounts(wslArgs([{ path: "/", write: false }, { path: "/mnt/d", write: true }]));
		expect(named).toContainEqual(["--bind-try", "/mnt/d", "/mnt/d"]);
		expect(named).not.toContainEqual(["--tmpfs", "/mnt/d"]);
		expect(named).toContainEqual(["--tmpfs", "/mnt/c"]);
		// Without a grant above them, drives are simply not mounted.
		const home = mounts(wslArgs([{ path: `${HOME}/code`, write: true }]));
		expect(home.some((entry) => entry.some((part) => part.startsWith("/mnt")))).toBe(false);
	});

	it("refuses a protected path inside a folder granted on a drive, which other spellings of its name would reach", () => {
		const file = "/state/access.jsonc";
		const config = (folders: string[], extra: Record<string, unknown> = {}) =>
			JSON.stringify({ folders: folders.map((path) => ({ path, access: "read-write" })), ...extra });
		// DrvFs ignores case (SECRETS) and NTFS gives long names 8.3 forms (SECRET~1): a mask on `secrets` hides one name only.
		const refused = policyFrom(config(["/mnt/c/Users/u/proj"], { deny: ["/mnt/c/Users/u/proj/secrets"] }), file, "/state", host);
		expect(refused.grants).toEqual([]);
		expect(refused.summary.error).toContain("/mnt/c/Users/u/proj/secrets is protected but inside /mnt/c/Users/u/proj, on the Windows drive /mnt/c");
		expect(denial(refused, "/mnt/c/Users/u/proj/SECRETS/key", "read", file)).toContain("not accessible");
		// The same under the drive granted by name, or a tool path on it.
		expect(policyFrom(config(["/mnt/c"], { deny: ["/mnt/c/Users/u/AppData"] }), file, "/state", host).summary.error).toContain("on the Windows drive /mnt/c");
		expect(policyFrom(config([], { toolPaths: ["/mnt/d/tools"], deny: ["/mnt/d/tools/keys"] }), file, "/state", host).summary.error).toContain("/mnt/d/tools/keys");
		// A rule naming the granted folder itself, a drive no grant reaches, or a folder on ext4 is kept.
		for (const ok of [
			config(["/mnt/c/Users/u/proj"], { deny: ["/mnt/c/Users/u/proj"] }),
			config(["/"], { deny: ["/mnt/c", "/mnt/d/x"] }),
			config([`${HOME}/code`], { deny: [`${HOME}/code/private`] }),
		]) {
			expect(policyFrom(ok, file, "/state", host).summary.error).toBeUndefined();
		}
		// Off WSL, /mnt/c is a folder like any other.
		expect(policyFrom(config(["/mnt/c/Users/u/proj"], { deny: ["/mnt/c/Users/u/proj/secrets"] }), file, "/state", { os: "linux" }).summary.error).toBeUndefined();
	});

	it("denies WSL's shared folders where the automount root puts them, / included", () => {
		const file = "/state/access.jsonc";
		const config = JSON.stringify({ folders: [{ path: "/", access: "read" }] });
		const at = (root: string) => policyFrom(config, file, "/state", { os: "wsl", wsl: { ...host.wsl!, automountRoot: root, roots: [root], drives: [] } });
		expect(at("/windir").deny).toEqual(expect.arrayContaining(["/windir/wsl", "/windir/wslg", "/mnt/wsl", "/mnt/wslg"]));
		const top = at("/");
		expect(top.deny).toEqual(expect.arrayContaining(["/wsl", "/wslg"]));
		expect(denial(top, "/wsl/docker-desktop/shared-sockets", "read", file)).toContain("is protected");
		expect(policyFrom("{", file, "/state", { os: "wsl", wsl: { ...host.wsl!, automountRoot: "/", roots: ["/"] } }).deny).toContain("/wslg");
		expect(wslDeny(["/mnt"])).toEqual(WSL_DENY);
	});

	it("mounts no grant or tool path inside a protected path: the protected path beats it", () => {
		const shared = mounts(wslArgs([{ path: "/mnt/wsl/shared", write: true }], { toolPaths: ["/mnt/wslg/tools"] }));
		expect(shared.some((entry) => entry.some((part) => part.startsWith("/mnt/wsl")))).toBe(false);
		// A folder on C: under a protected C:, with / granted: the drive stays an empty folder.
		const c = mounts(wslArgs([{ path: "/", write: false }, { path: "/mnt/c/Users/u/proj", write: true }], { deny: [...deny, "/mnt/c"] }));
		expect(c.some((entry) => entry.includes("/mnt/c/Users/u/proj"))).toBe(false);
		expect(c).toContainEqual(["--tmpfs", "/mnt/c"]);
		// Elsewhere on Linux too.
		const linux = mounts(args(policy({ grants: [{ path: `${HOME}/.ssh/keys`, write: true }], deny: [`${HOME}/.ssh`] })));
		expect(linux.some((entry) => entry.includes(`${HOME}/.ssh/keys`))).toBe(false);
	});

	it("leaves a drive inside a masked folder to the mask, which would hide its mount point", () => {
		const m = mounts(wslArgs([{ path: "/", write: false }], { deny: [...deny, "/mnt"] }));
		expect(m).toContainEqual(["--tmpfs", "/mnt"]);
		for (const drive of ["/mnt/c", "/mnt/d"]) {
			expect(m).not.toContainEqual(["--tmpfs", drive]);
			expect(m).not.toContainEqual(["--remount-ro", drive]);
		}
	});

	it("covers only folders at a drive letter: a file or link there is no drive's mount point", () => {
		const odd = (path: string): PathKind => (path === "/mnt/d" ? "file" : path === "/mnt/c" ? { symlink: "/home/u/c" } : wslKind(path));
		const m = mounts(bwrapArgs(policy({ grants: [{ path: "/", write: false }], deny, wsl }), { tmp: "/t", kind: odd }));
		for (const drive of ["/mnt/c", "/mnt/d"]) {
			expect(m).not.toContainEqual(["--tmpfs", drive]);
			expect(m).not.toContainEqual(["--remount-ro", drive]);
		}
	});

	it("keeps the file methods off a drive letter not mounted yet, as commands' PATH is", () => {
		const file = "/state/access.jsonc";
		const p = policy({ grants: [{ path: "/", write: true }], wsl });
		expect(denial(p, "/mnt/e/x", "write", file)).toContain("is on the Windows drive /mnt/e");
		expect(denial(p, "/mnt/wsl2/x", "write", file)).toBeUndefined();
		expect(denial(policy({ grants: [{ path: "/mnt/e", write: true }], wsl }), "/mnt/e/x", "write", file)).toBeUndefined();
	});

	it("creates no placeholder on a drive the grant above it does not reach", () => {
		const p = policy({ grants: [{ path: "/", write: true }], deny: ["/mnt/c/Users/u/.aws", "/mnt/e/key", `${HOME}/.aws`], wsl });
		expect(denyPlaceholders(p, [`${HOME}/.aws`], HOME, wslKind).map((entry) => entry.path)).toEqual([`${HOME}/.aws`]);
	});

	it("reloads when a Windows drive is mounted anywhere, not only at a letter", () => {
		const before = "96 66 0:72 / /mnt/c rw,noatime - 9p C:\\134 rw,aname=drvfs;path=C:\\";
		const after = `${before}\n97 66 0:73 / /media/usb rw,noatime - 9p E:\\134 rw,aname=drvfs;path=E:\\`;
		const exists = (path: string) => path === "/mnt/c";
		expect(wslDriveStamp("/mnt", after, exists)).not.toBe(wslDriveStamp("/mnt", before, exists));
		expect(wslDriveStamp("/mnt", before, (path) => exists(path) || path === "/mnt/f")).not.toBe(wslDriveStamp("/mnt", before, exists));
		expect(wslDriveStamp("/mnt", before, exists)).toBe(wslDriveStamp("/mnt", before, exists));
	});

	it("refuses a protected path inside a granted drive folder spelt in another case, and a grant inside one spelt so", () => {
		const file = "/state/access.jsonc";
		const config = (folders: string[], extra: Record<string, unknown> = {}) =>
			JSON.stringify({ folders: folders.map((path) => ({ path, access: "read-write" })), ...extra });
		const lower = policyFrom(config(["/mnt/c/Users/Alice/proj"], { deny: ["/mnt/c/users/alice/proj/secrets"] }), file, "/state", host);
		expect(lower.summary.error).toContain("/mnt/c/users/alice/proj/secrets is protected but inside /mnt/c/Users/Alice/proj, on the Windows drive /mnt/c");
		expect(denial(lower, "/mnt/c/Users/Alice/proj/secrets/key", "read", file)).toContain("not accessible");
		// The granted folder itself, in another case: bubblewrap would mount the grant's name and mask none.
		const itself = policyFrom(config(["/mnt/c/Users/Alice/Proj"], { deny: ["/mnt/c/Users/Alice/proj"] }), file, "/state", host);
		expect(itself.summary.error).toContain("/mnt/c/Users/Alice/proj is protected but inside /mnt/c/Users/Alice/Proj");
		// A grant inside a protected folder, spelt in another case, would be mounted with nothing masked.
		const inside = policyFrom(config(["/", "/mnt/c/users/alice/proj/src"], { deny: ["/mnt/c/Users/Alice/proj"] }), file, "/state", host);
		expect(inside.summary.error).toContain("/mnt/c/users/alice/proj/src is inside /mnt/c/Users/Alice/proj, which is protected, spelt in another case on the Windows drive /mnt/c");
		// Spelt alike, that grant is simply not mounted (the protected path beats it). The drive's mount point is a Linux
		// name, compared as spelt: /mnt/C is not C:.
		expect(policyFrom(config(["/", "/mnt/c/Users/Alice/proj/src"], { deny: ["/mnt/c/Users/Alice/proj"] }), file, "/state", host).summary.error).toBeUndefined();
		expect(policyFrom(config(["/mnt/C/Users/Alice/proj"], { deny: ["/mnt/c/users/alice/proj/x"] }), file, "/state", host).summary.error).toBeUndefined();
	});

	it("keeps a drive mounted inside another to its own grants, in the file methods and in bubblewrap", () => {
		const file = "/state/access.jsonc";
		const nested = { ...wsl, drives: ["/mnt/c", "/mnt/c/mounted", "/mnt/d"] };
		const nestedKind = (path: string): PathKind => (path === "/mnt/c/mounted" || path === "/mnt/c/Users/u/proj/e" ? "dir" : wslKind(path));
		const p = policy({ grants: [{ path: "/mnt/c", write: true }, { path: "/mnt/c/mounted", write: false }], wsl: nested });
		expect(denial(p, "/mnt/c/mounted/file.txt", "write", file)).toContain("read-only");
		expect(denial(p, "/mnt/c/mounted/file.txt", "read", file)).toBeUndefined();
		expect(denial(p, "/mnt/c/Users/x", "write", file)).toBeUndefined();
		const m = mounts(bwrapArgs(p, { tmp: "/t", kind: nestedKind }));
		expect(at(m, ["--ro-bind-try", "/mnt/c/mounted", "/mnt/c/mounted"])).toBeGreaterThan(at(m, ["--bind-try", "/mnt/c", "/mnt/c"]));
		// A drive mounted in a granted folder, not granted itself: denied to the file methods, an empty folder to commands.
		const proj = policy({ grants: [{ path: "/mnt/c/Users/u/proj", write: true }], wsl: { ...wsl, drives: ["/mnt/c", "/mnt/c/Users/u/proj/e"] } });
		expect(denial(proj, "/mnt/c/Users/u/proj/e/x", "read", file)).toContain("is on the Windows drive /mnt/c/Users/u/proj/e");
		const pm = mounts(bwrapArgs(proj, { tmp: "/t", kind: nestedKind }));
		expect(at(pm, ["--tmpfs", "/mnt/c/Users/u/proj/e"])).toBeGreaterThan(at(pm, ["--bind-try", "/mnt/c/Users/u/proj", "/mnt/c/Users/u/proj"]));
		expect(pm).toContainEqual(["--remount-ro", "/mnt/c/Users/u/proj/e"]);
	});

	it("keeps virtiofs mode's drives from a grant of /: their shared mount under /run/wsl, and one mounted off the letters", () => {
		const file = "/state/access.jsonc";
		const guid = "3e5a5b6c-1f2d-4c3b-9a8e-7d6c5b4a3f2e";
		const mountinfo = [
			"40 30 0:41 / /run/wsl/virtiofs-mounts/drvfs rw,relatime - virtiofs drvfs rw",
			`41 30 0:41 /${guid} /mnt/c rw,noatime - virtiofs drvfs rw`,
			"42 30 0:42 / /media/usb rw,noatime - virtiofs 8f0e1d2c-3b4a-5968-7a6b-5c4d3e2f1a0b rw",
		].join("\n");
		const drives = windowsDrives(mountinfo, "/mnt", (path) => path === "/mnt/c");
		const p = policyFrom(JSON.stringify({ folders: [{ path: "/", access: "read-write" }] }), file, "/state", { os: "wsl", wsl: { ...host.wsl!, drives } });
		expect(p.deny).toContain("/run/wsl");
		expect(denial(p, `/run/wsl/virtiofs-mounts/drvfs/${guid}/Users/me/.ssh/id_ed25519`, "read", file)).toContain("is protected");
		expect(denial(p, "/media/usb/x", "read", file)).toContain("is on the Windows drive /media/usb");
		const m = mounts(bwrapArgs(p, { tmp: "/t", kind: (path) => (path === "/run/wsl" || path === "/media/usb" ? "dir" : wslKind(path)) }));
		expect(m).toContainEqual(["--tmpfs", "/run/wsl"]);
		expect(m).toContainEqual(["--tmpfs", "/media/usb"]);
		expect(m).toContainEqual(["--remount-ro", "/media/usb"]);
	});

	it("denies WSL's shared folders under every root WSL may have booted with", () => {
		const config = JSON.stringify({ folders: [{ path: "/", access: "read" }] });
		const pending = policyFrom(config, "/state/access.jsonc", "/state", { os: "wsl", wsl: { ...host.wsl!, roots: ["/mnt", "/windir"] } });
		expect(pending.deny).toEqual(expect.arrayContaining(["/mnt/wsl", "/mnt/wslg", "/windir/wsl", "/windir/wslg"]));
		expect(denial(pending, "/windir/wsl/docker-desktop/x", "read", "/state/access.jsonc")).toContain("is protected");
	});

	it("drops WSL's interop variables, and loads the seccomp filter when asked", () => {
		const argv = bwrapArgs(policy({ wsl }), { tmp: "/t", kind: wslKind, seccomp: 3 }).join(" ");
		for (const name of ["WSL_INTEROP", "WSLENV", "WSL_DISTRO_NAME", "WSL2_GUI_APPS_ENABLED", "PULSE_SERVER"]) expect(argv).toContain(`--unsetenv ${name}`);
		expect(argv).toContain("--seccomp 3");
		expect(args(policy({})).join(" ")).not.toContain("--seccomp");
	});

	it("opens the seccomp filter for bubblewrap, inside pasta when it runs", () => {
		const alone = shellCommand("/usr/bin/bwrap", ["--seccomp", "3"], { ok: false, reason: "no network" }, [], "/state/sandbox/vsock.bpf");
		expect(alone).toBe(`exec '/usr/bin/bwrap' '--seccomp' '3' --chdir "$(pwd -P)" -- /bin/bash "$@" 3<'/state/sandbox/vsock.bpf'`);
		const network = { ok: true as const, pasta: "/usr/bin/pasta", before: [], loopback: ["--no-map-gw"], through: [] };
		const inside = shellCommand("/usr/bin/bwrap", ["--seccomp", "3"], network, [], "/state/sandbox/vsock.bpf");
		expect(inside).toContain(`'--' '/bin/sh' '-c' 'f=$1; shift; exec "$@" 2>&1 3<"$f"' 'sh' '/state/sandbox/vsock.bpf' '/usr/bin/bwrap' '--seccomp' '3'`);
	});

	// For real, where bubblewrap runs: perl makes the calls (Node has no vsock sockets), errno's text is what it says.
	const perl = spawnSync("perl", ["-e", "1"]).status === 0;
	it.runIf(process.platform === "linux" && perl && probeBubblewrap().ok)("refuses vsock sockets and io_uring under the filter, through the shell wrapper's line", () => {
		const calls = String.raw`socket(V, 40, 1, 0) ? print "vsock: made\n" : print "vsock: $!\n"; $p = "\0" x 120; syscall(425, 1, $p) == -1 ? print "io_uring: $!\n" : print "io_uring: made\n"; socket(T, 2, 1, 0) ? print "inet: made\n" : print "inet: $!\n";`;
		const dir = mkdtempSync(join(tmpdir(), "bwrap-seccomp-"));
		try {
			const filter = join(dir, "vsock.bpf");
			writeFileSync(filter, vsockFilter());
			const bwrap = findBwrap()!;
			const p = policy({ wsl });
			const line = shellCommand(bwrap, bwrapArgs(p, { tmp: dir, seccomp: 3 }), undefined, [], filter);
			const under = spawnSync("/bin/sh", ["-c", line, "sh", "-c", `perl -e '${calls}'`], { cwd: "/", encoding: "utf8" });
			expect(under.stdout).toContain("vsock: Operation not permitted");
			expect(under.stdout).toContain("io_uring: Operation not permitted");
			expect(under.stdout).toContain("inet: made");
			// Without the filter, whatever the kernel says, it is not the filter's refusal.
			const plain = spawnSync("/bin/sh", ["-c", shellCommand(bwrap, bwrapArgs(p, { tmp: dir }), undefined), "sh", "-c", `perl -e '${calls}'`], { cwd: "/", encoding: "utf8" });
			expect(plain.stdout).not.toContain("vsock: Operation not permitted");
			expect(plain.stdout).toContain("inet: made");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("refuses to sandbox on WSL 1, which has no namespaces", () => {
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		try {
			Object.defineProperty(process, "platform", { ...platform, value: "linux" });
			expect(sandboxUnavailable(policy({ wsl: { ...wsl, version: 1 } }))).toBe(WSL1_UNSUPPORTED);
		} finally {
			Object.defineProperty(process, "platform", platform);
		}
		expect(WSL1_UNSUPPORTED).toContain("wsl.exe --set-version");
	});

	it("warns about the runner's code and granted folders on a Windows drive", () => {
		const p = policy({ wsl, summary: { folders: [{ path: "/mnt/c/Users/u/proj", access: "read-write" }, { path: `${HOME}/code`, access: "read" }, { path: "/mnt/e/x", access: "read" }] } });
		const warnings = windowsDriveWarnings(p, "/mnt/c/code/pi-term");
		expect(warnings).toHaveLength(3);
		expect(warnings[0]).toContain("the runner's code (/mnt/c/code/pi-term) is on a Windows drive");
		expect(warnings[1]).toContain("/mnt/c/Users/u/proj");
		expect(warnings[2]).toContain("/mnt/e/x");
		expect(warnings[0]).toContain("file permissions are not real");
		expect(windowsDriveWarnings(policy({ summary: { folders: [{ path: "/mnt/c", access: "read" }] } }), "/mnt/c/x")).toEqual([]);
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
