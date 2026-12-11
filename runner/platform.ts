import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Which kind of machine the runner is on: macOS, plain Linux (a container included), or Linux under WSL (Windows
 * Subsystem for Linux). Node calls WSL Linux, but the sandbox must treat it apart: Windows programs started from it run
 * outside every Linux sandbox, and the Windows drives under /mnt are another machine's disks.
 *
 * Detection reads only what `HostFacts` gives it, so tests can describe any machine.
 */

/** The OS families a runner reports. The same values as `RunnerOs` in the hello (PR1's src/runner/protocol.ts). */
export type RunnerOs = "darwin" | "linux" | "wsl" | "other";

/** What detection may look at: the platform, the environment, and files. */
export type HostFacts = {
	readonly platform: NodeJS.Platform;
	readonly env: Readonly<Record<string, string | undefined>>;
	read(path: string): string | undefined;
	exists(path: string): boolean;
	/** Whether `path` is a directory itself, not a file or a symlink (to a directory or not). */
	directory(path: string): boolean;
};

export type WslInfo = {
	/** WSL 1 translates Linux calls inside Windows and has no namespaces, so bubblewrap cannot run there. */
	readonly version: 1 | 2;
	/** The distro's name, from WSL_DISTRO_NAME (set in sessions WSL starts, not always in services). */
	readonly distro?: string;
	/** Whether Windows programs can be started from Linux: WSL's binfmt entry is registered and enabled. */
	readonly interop: boolean;
	/** systemd as /etc/wsl.conf asks for it (`[boot] systemd=true`), and as it is running now (PID 1). */
	readonly systemd: { readonly configured: boolean; readonly running: boolean };
	/** Where WSL mounts the Windows drives: /mnt unless /etc/wsl.conf's `[automount] root` moves it. */
	readonly automountRoot: string;
	/** Every root WSL's shared folders (`<root>/wsl`, `<root>/wslg`) may be under (see `automountRoots`). */
	readonly roots: readonly string[];
	/** The Windows drives' mount points, canonical as mounted (see `windowsDrives`). */
	readonly drives: readonly string[];
};

export type HostPlatform = {
	readonly os: RunnerOs;
	/** Inside a container (Docker, Podman): plain Linux to the runner, even on a WSL 2 kernel. */
	readonly container?: boolean;
	readonly wsl?: WslInfo;
};

export const hostFacts: HostFacts = {
	platform: process.platform,
	env: process.env,
	read(path) {
		try {
			return readFileSync(path, "utf8");
		} catch {
			return undefined;
		}
	},
	exists: (path) => existsSync(path),
	directory: (path) => {
		try {
			return lstatSync(path).isDirectory();
		} catch {
			return false;
		}
	},
};

/** WSL's binfmt entries for Windows programs; WSLInterop-late is the one WSL registers again after systemd starts. */
const INTEROP_ENTRIES = ["/proc/sys/fs/binfmt_misc/WSLInterop", "/proc/sys/fs/binfmt_misc/WSLInterop-late"];

/** One value from an INI file such as /etc/wsl.conf: section and key ignore case, `#` and `;` start comments. */
export function iniValue(text: string | undefined, section: string, key: string): string | undefined {
	let current = "";
	let found: string | undefined;
	for (const raw of (text ?? "").split("\n")) {
		const line = raw.replace(/\s[#;].*$/, "").trim();
		if (!line || line.startsWith("#") || line.startsWith(";")) continue;
		const header = /^\[([^\]]+)\]$/.exec(line);
		if (header) current = header[1].trim().toLowerCase();
		else if (current === section.toLowerCase()) {
			const eq = line.indexOf("=");
			if (eq > 0 && line.slice(0, eq).trim().toLowerCase() === key.toLowerCase()) {
				// The last one wins, as WSL reads it.
				found = line.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1");
			}
		}
	}
	return found;
}

/** The automount root without its trailing slash; "/" stays "/". Anything that is not absolute falls back to /mnt. */
function automountRoot(conf: string | undefined): string {
	const root = iniValue(conf, "automount", "root");
	if (root === undefined || !root.startsWith("/")) return "/mnt";
	return root.replace(/\/+$/, "") || "/";
}

const unescapeMount = (field: string) => field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));

/** The names WSL keeps for Windows drives under the automount root: `<root>/a` to `<root>/z`. */
export function letterFolders(root: string): string[] {
	return "abcdefghijklmnopqrstuvwxyz".split("").map((letter) => join(root, letter));
}

type MountEntry = { readonly mountPoint: string; readonly fstype: string; readonly options: string };

/** The mount table's entries (/proc/self/mountinfo): mount point, file system type, and its own options. */
function mountEntries(mountinfo: string | undefined): MountEntry[] {
	const entries: MountEntry[] = [];
	for (const line of (mountinfo ?? "").split("\n")) {
		const split = line.indexOf(" - ");
		if (split < 0) continue;
		const mountPoint = unescapeMount(line.slice(0, split).split(" ")[4] ?? "");
		const [fstype = "", , options = ""] = line.slice(split + 3).split(" ");
		if (mountPoint.startsWith("/")) entries.push({ mountPoint, fstype, options });
	}
	return entries;
}

/**
 * Whether a mount serves a Windows drive wherever it is: drvfs (WSL 1), 9p serving drvfs (WSL 2), or virtiofs (WSL 2's
 * virtiofs mode). WSL itself takes every virtiofs mount for a drive (it remounts them all as drvfs, config.cpp), and a
 * bind mount of a drive folder elsewhere keeps the drive's type and options, so it counts too.
 */
const windowsMount = (entry: MountEntry) =>
	entry.fstype === "drvfs" || entry.fstype === "virtiofs" || (entry.fstype === "9p" && /(^|[,;])aname=drvfs([,;]|$)/.test(entry.options));

/**
 * The Windows drives' mount points: from the mount table (/proc/self/mountinfo), every mount serving one
 * (`windowsMount`: at a letter or anywhere else, including virtiofs mode's shared mount under /run/wsl), and 9p mounts at
 * `<root>/<letter>`; and any `<root>/<letter>` folder there is, mounted or not, as WSL keeps those names for drives (one
 * mounted later, such as a USB disk, is then covered from the start). Only a folder: a file or a symlink at a letter is
 * no drive's mount point, and a symlink's target is not a drive. /usr/lib/wsl/drivers is 9p too, but not drvfs.
 */
export function windowsDrives(mountinfo: string | undefined, root: string, directory: (path: string) => boolean): string[] {
	const letter = (path: string) => /[A-Za-z]$/.test(path) && path === join(root, path.slice(-1));
	const drives = new Set<string>();
	for (const entry of mountEntries(mountinfo)) {
		if (windowsMount(entry) || (entry.fstype === "9p" && letter(entry.mountPoint))) drives.add(entry.mountPoint);
	}
	for (const path of letterFolders(root)) {
		if (directory(path)) drives.add(path);
	}
	return [...drives].sort();
}

/**
 * Every root WSL's shared folders may be under. WSL moves them to `<root>/wsl` and `<root>/wslg` at boot, with the root
 * it read then; /etc/wsl.conf as it reads now may say otherwise until WSL restarts. So: the configured root, / for an
 * empty `root =` (WSL turns an empty prefix into /), and each root the mounted drives show: the folder holding a drive
 * mounted at a letter, and the `symlinkroot=` WSL gives its 9p drives.
 */
export function automountRoots(mountinfo: string | undefined, conf: string | undefined): string[] {
	const roots = new Set([automountRoot(conf)]);
	if (iniValue(conf, "automount", "root") === "") roots.add("/");
	for (const entry of mountEntries(mountinfo)) {
		if (!windowsMount(entry)) continue;
		if (/\/[A-Za-z]$/.test(entry.mountPoint)) roots.add(dirname(entry.mountPoint));
		const link = /(?:^|[,;])symlinkroot=([^,;]+)/.exec(entry.options)?.[1];
		if (link?.startsWith("/")) roots.add(link.replace(/\/+$/, "") || "/");
	}
	return [...roots].sort();
}

/**
 * What kind of machine this is. WSL is told by its kernel (`Microsoft` in /proc/version on WSL 1, `microsoft` on WSL 2's
 * kernels) or, for a custom WSL 2 kernel, by the distro's own signs: WSL_DISTRO_NAME, the interop binfmt entry, or
 * /run/WSL. A container is plain Linux whatever its kernel: Docker Desktop's run on a WSL 2 kernel but have none of
 * WSL's ways into Windows.
 *
 * A container's markers (/.dockerenv, /run/.containerenv, the `container` variable) count only without WSL's own signs
 * for this distro: /run/WSL, where WSL's interop servers are (WSL creates it at every boot, and /init finds no way into
 * Windows without it), and WSL_DISTRO_NAME. A distro brought in with `docker export` and `wsl --import` keeps
 * /.dockerenv, and WSL starts systemd with `container=wsl`; taking either for a container would drop every WSL rule. The
 * binfmt entry is no such sign: WSL registers it for the whole VM, so a privileged container on Docker Desktop that
 * mounts binfmt_misc sees it too, without a way to use it. WSL 1 runs no containers (it has no namespaces).
 */
export function detectPlatform(facts: HostFacts = hostFacts): HostPlatform {
	if (facts.platform === "darwin") return { os: "darwin" };
	if (facts.platform !== "linux") return { os: "other" };
	const kernel = `${facts.read("/proc/version") ?? ""}\n${facts.read("/proc/sys/kernel/osrelease") ?? ""}`;
	// WSL 1's made-up kernel: "4.4.0-19041-Microsoft (Microsoft@Microsoft.com)". WSL 2's: "5.15.x-microsoft-standard-WSL2".
	const wsl1 = /-Microsoft\b/.test(kernel) && !/WSL2/i.test(kernel);
	const distro = facts.env.WSL_DISTRO_NAME || undefined;
	const own = distro !== undefined || facts.exists("/run/WSL");
	const variable = facts.env.container;
	const marked = facts.exists("/.dockerenv") || facts.exists("/run/.containerenv") || (variable !== undefined && variable !== "" && variable !== "wsl");
	if (marked && !own && !wsl1) return { os: "linux", container: true };
	const interopEntries = INTEROP_ENTRIES.map((path) => facts.read(path)).filter((text) => text !== undefined);
	const signs = own || interopEntries.length > 0;
	if (!wsl1 && !/microsoft/i.test(kernel) && !signs) return { os: "linux" };
	const conf = facts.read("/etc/wsl.conf");
	const root = automountRoot(conf);
	const mountinfo = facts.read("/proc/self/mountinfo");
	return {
		os: "wsl",
		wsl: {
			version: wsl1 ? 1 : 2,
			...(distro !== undefined && { distro }),
			interop: interopEntries.some((text) => text.trimStart().startsWith("enabled")),
			systemd: {
				configured: /^(true|yes|1)$/i.test(iniValue(conf, "boot", "systemd") ?? ""),
				// sd_booted(3): systemd is PID 1.
				running: facts.exists("/run/systemd/system"),
			},
			automountRoot: root,
			roots: automountRoots(mountinfo, conf),
			drives: windowsDrives(mountinfo, root, (path) => facts.directory(path)),
		},
	};
}

let detected: HostPlatform | undefined;

/** This machine, detected once (the drives change; `detectPlatform` reads them again). */
export function hostPlatform(): HostPlatform {
	detected ??= detectPlatform();
	return detected;
}

/** The hello's `os` for this machine: WSL as `wsl`, a container (even on a WSL kernel) as `linux`. */
export function runnerOs(platform: HostPlatform = hostPlatform()): RunnerOs {
	return platform.os;
}

/** What confines shell commands, as the hello reports it. The same values as `RunnerSandbox` in src/runner/protocol.ts. */
export type RunnerSandbox = "seatbelt" | "bwrap" | "container" | "none";

/**
 * The hello's `sandbox`: Seatbelt on macOS, the container where access.jsonc says commands run in one (the cloud
 * machine), bubblewrap on Linux and WSL when it can run (`unavailable` is access.ts's `sandboxUnavailable()`), else
 * nothing: shell and file tools are refused then, never run unconfined.
 */
export function runnerSandbox(os: RunnerOs, shell: "sandbox" | "container", unavailable: string | undefined): RunnerSandbox {
	if (os === "darwin") return "seatbelt";
	if (shell === "container") return "container";
	if ((os === "linux" || os === "wsl") && unavailable === undefined) return "bwrap";
	return "none";
}

/** Paths at or under `<root>/<letter>`: the names WSL keeps for Windows drives. */
function driveLetter(root: string): RegExp {
	const prefix = root === "/" ? "" : root;
	return new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/[A-Za-z](/|$)`);
}

/**
 * The drive `path` is on, if it is on a Windows drive: the deepest that holds it, as a drive mounted inside another
 * (at a folder on C:) is a volume of its own, with its own grants.
 */
export function windowsDriveOf(path: string, drives: readonly string[]): string | undefined {
	let found: string | undefined;
	for (const drive of drives) {
		if ((path === drive || path.startsWith(`${drive}/`)) && (found === undefined || drive.length > found.length)) found = drive;
	}
	return found;
}

/** Whether `path` is on a Windows drive: on one of `drives`, or under `<root>/<letter>`, mounted or not. */
export function onWindowsDrive(path: string, wsl: Pick<WslInfo, "drives" | "automountRoot">): boolean {
	return windowsDriveOf(path, wsl.drives) !== undefined || driveLetter(wsl.automountRoot).test(path);
}

/**
 * PATH without the Windows folders WSL appends to it (`[interop] appendWindowsPath`): everything on a Windows drive, or
 * under `<root>/<letter>` whether mounted or not, and empty entries (the working directory). Their programs are
 * Windows ones, which never run in the sandbox. The shell wrapper does the same in sh (`sandboxPathFilter`).
 */
export function withoutWindowsPath(path: string, wsl: Pick<WslInfo, "drives" | "automountRoot">): string {
	return path
		.split(":")
		.filter((entry) => entry !== "" && !onWindowsDrive(entry, wsl))
		.join(":");
}

/** One line for the runner's log about WSL: what it is, and what keeps the runner running there. */
export function describeWsl(wsl: WslInfo): string {
	const name = `WSL ${wsl.version}${wsl.distro !== undefined ? ` (${wsl.distro})` : ""}`;
	const systemd = wsl.systemd.running
		? "systemd running"
		: "systemd off, so nothing restarts the runner (set [boot] systemd=true in /etc/wsl.conf, then wsl.exe --shutdown)";
	const interop = wsl.interop ? "Windows interop on, closed to commands" : "Windows interop off";
	return `platform: ${name}; ${systemd}; ${interop}; Windows drives ${wsl.drives.join(", ") || "none"}, denied unless granted by name`;
}

/** What install.sh needs to know, one `key=value` per line (runner/install-report.ts prints them for it). */
export function installReport(platform: HostPlatform, paths: { readonly repo: string; readonly folders: readonly string[]; readonly path: string }): string[] {
	const lines = [`os=${platform.os}`];
	const wsl = platform.wsl;
	if (wsl === undefined) return lines;
	lines.push(`wsl=${wsl.version}`);
	if (wsl.distro !== undefined) lines.push(`distro=${wsl.distro}`);
	lines.push(`systemd=${wsl.systemd.running ? "running" : wsl.systemd.configured ? "configured" : "off"}`);
	lines.push(`interop=${wsl.interop ? "on" : "off"}`);
	lines.push(`path=${withoutWindowsPath(paths.path, wsl)}`);
	for (const folder of [paths.repo, ...paths.folders]) {
		if (onWindowsDrive(folder, wsl)) lines.push(`slow=${folder}`);
	}
	return lines;
}
