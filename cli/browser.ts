/**
 * `pt runtime browser` (macOS): the headless browser for the agent's screenshot tool, Google's chrome-headless-shell. Not
 * the user's Chrome, which can't load inside the sandbox. It goes where runner/install.sh puts it, so each finds the
 * other's; commands may run it there, not change it (runner/access.ts screenshotBrowserGrant).
 */
import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { writePrivate } from "../runner/pair.ts";
import { download, noteChange, removeDownloads, staging } from "./download.ts";
import type { Host } from "./service.ts";

const execute = promisify(execFile);

/** One download. `folder/inside` is where the program is, as @puppeteer/browsers, which install.sh uses, names them. */
export type Build = { readonly version: string; readonly folder: string; readonly inside: string; readonly url: string; readonly sha256: string };

/** The Chrome for Testing build, the same as runner/install.sh's BROWSER_BUILD. */
const VERSION = "158.0.8127.88";
/**
 * Google publishes no sha256. These are of the files at the addresses below, downloaded on 2026-12-29, whose md5 was the
 * one Google's storage gives for them (x-goog-hash). To move to another build, do the same.
 */
const SHA256: Partial<Record<string, { readonly platform: string; readonly folder: string; readonly sha256: string }>> = {
	arm64: { platform: "mac-arm64", folder: "mac_arm", sha256: "69320f6869c4defbbdac8b8fa83aef65dc63975e83bbd06899b75dbea5c464b3" },
	x64: { platform: "mac-x64", folder: "mac", sha256: "dc1ac31965cb2ec7794aed8c66127aceea304ae15353cd56fc4b8bde44091548" },
};

export function browserBuild(arch: string = process.arch): Build {
	const pin = SHA256[arch];
	if (pin === undefined) throw new Error(`there is no screenshot browser for this chip (${arch})`);
	const inside = `chrome-headless-shell-${pin.platform}`;
	return { version: VERSION, folder: `${pin.folder}-${VERSION}`, inside, url: `https://storage.googleapis.com/chrome-for-testing-public/${VERSION}/${pin.platform}/${inside}.zip`, sha256: pin.sha256 };
}

/** The user's answer, which the runner goes by too. */
const answerFile = (stateDir: string) => join(stateDir, "screenshot-browser");

export function browserAnswer(stateDir: string): boolean | undefined {
	const answer = existsSync(answerFile(stateDir)) ? readFileSync(answerFile(stateDir), "utf8").trim() : "";
	return answer === "yes" ? true : answer === "no" ? false : undefined;
}

const runs = ({ signal }: Host, folder: string) =>
	execute(join(folder, "chrome-headless-shell"), ["--version"], { timeout: 60_000, signal }).then(
		({ stdout }) => stdout.trim(),
		() => undefined,
	);

/** Installs the pinned build unless it is there and runs, and removes other versions. Until it runs, the one in use stays. True: something changed. */
export async function installBrowser(host: Host, stateDir: string, build = browserBuild()): Promise<boolean> {
	// Kept first: after a failed download, the next install tries again.
	writePrivate(answerFile(stateDir), "yes\n");
	return staging(host.home, "browser", async (stage, root) => {
		const versions = join(root, "chrome-headless-shell");
		const target = join(versions, build.folder);
		const others = () => existsSync(versions) && readdirSync(versions).filter((each) => each !== build.folder).forEach((each) => rmSync(join(versions, each), { recursive: true, force: true }));
		const current = join(root, "current");
		const inUse = existsSync(current) ? realpathSync(current) : undefined;
		const there = inUse === join(target, build.inside) ? await runs(host, inUse) : undefined;
		if (there !== undefined) {
			others();
			host.say(`The screenshot browser is there: ${there}.`);
			return false;
		}
		host.say("Downloading the screenshot browser (105 MB)...");
		const archive = join(stage, "browser.zip");
		await download(host, build.url, archive, build.sha256);
		const unpacked = join(stage, build.folder);
		await execute("/usr/bin/ditto", ["-x", "-k", archive, unpacked], { signal: host.signal });
		const version = await runs(host, join(unpacked, build.inside));
		if (host.interrupted?.()) throw new Error("interrupted");
		if (version === undefined) throw new Error("the downloaded browser doesn't run");
		if (lstatSync(versions, { throwIfNoEntry: false })?.isDirectory() === false) rmSync(versions);
		mkdirSync(versions, { recursive: true });
		// One there already is broken: a working one was kept above.
		if (lstatSync(target, { throwIfNoEntry: false })) renameSync(target, join(stage, "broken"));
		renameSync(unpacked, target);
		symlinkSync(join("chrome-headless-shell", build.folder, build.inside), join(stage, "current"));
		renameSync(join(stage, "current"), current);
		noteChange(stateDir);
		others();
		host.say(`Installed the screenshot browser: ${version}.`);
		return true;
	});
}

export function removeBrowser(host: Host, stateDir: string): void {
	writePrivate(answerFile(stateDir), "no\n");
	host.say(removeDownloads(host.home, "browser") ? "Removed the screenshot browser." : "No screenshot browser is installed.");
}
