import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FileShares } from "../files/shares.ts";
import type { RemoteExecutionEnv } from "../runner/remote-env.ts";

/**
 * The cloud machine's workspace kept between starts (tracker rank 20): `~/cloud` (the agent's clones, the npm, Go, and
 * uv caches, tools it installed) is packed into one tarball in R2 when the machine stops for idleness, and unpacked
 * when it next starts, before any tool runs. Without it every start was empty, and each task cloned and installed
 * everything again. Notes are not in it: they sync through their own repo.
 */

const context = BACKGROUND_CONTEXT;

export const WORKSPACE_KEY = "workspace/cloud.tgz";
/** Larger workspaces are not kept (and the last saved one stays); the agent is told to tidy ~/cloud. */
export const MAX_WORKSPACE_BYTES = 3 * 1024 ** 3;
/** The tarball's name inside ~/cloud, where the agent's shell may write and the runner may read; left out of itself. */
const TARBALL = ".pi-term-workspace.tgz";
const SAVE_TIMEOUT_S = 8 * 60;
const RESTORE_TIMEOUT_S = 6 * 60;

export type WorkspaceMachine = Pick<RemoteExecutionEnv, "exec" | "fileInfo" | "uploadFile" | "absolutePath">;

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** Pack ~/cloud and store it; a failure leaves the last saved workspace in place. */
export async function saveWorkspace(machine: WorkspaceMachine, shares: Pick<FileShares, "store">, home: string): Promise<{ saved: boolean; size?: number; error?: string }> {
	const tarball = `${home}/cloud/${TARBALL}`;
	const packed = await machine.exec(
		`cd ${quote(home)} && rm -f ${quote(tarball)} && tar --exclude=${quote(`cloud/${TARBALL}`)} -czf ${quote(tarball)} cloud`,
		{ timeout: SAVE_TIMEOUT_S },
		context,
	);
	if (!packed.ok) return { saved: false, error: packed.error.message };
	if (packed.value.exitCode !== 0) return { saved: false, error: `tar exited with ${packed.value.exitCode}` };
	try {
		const info = await machine.fileInfo(tarball, context);
		if (!info.ok) return { saved: false, error: info.error.message };
		if (info.value.size > MAX_WORKSPACE_BYTES) return { saved: false, error: `the workspace is ${Math.round(info.value.size / 1024 ** 2)} MB, over the ${MAX_WORKSPACE_BYTES / 1024 ** 3} GB kept` };
		const uploader = {
			absolutePath: machine.absolutePath.bind(machine),
			fileInfo: machine.fileInfo.bind(machine),
			uploadFile: async (path: string, url: string, partSize: number, ctx: typeof context) => ({ runnerId: "cloud", result: await machine.uploadFile(path, url, partSize, ctx) }),
		};
		const size = await shares.store(uploader, tarball, info.value.size, WORKSPACE_KEY, context);
		return { saved: true, size };
	} catch (error) {
		return { saved: false, error: error instanceof Error ? error.message : String(error) };
	} finally {
		await machine.exec(`rm -f ${quote(tarball)}`, { timeout: 30 }, context).catch(() => undefined);
	}
}

/** Unpack the saved workspace into ~/cloud, fetched by the machine from a one-time URL. */
export async function restoreWorkspace(machine: Pick<RemoteExecutionEnv, "exec">, home: string, url: string): Promise<{ restored: boolean; error?: string }> {
	// Into ~/cloud, without its own entry: the folder is root's (the agent only writes inside it), so tar can't set its times.
	const into = `${home}/cloud`;
	const result = await machine.exec(`set -o pipefail 2>/dev/null; curl -fsS ${quote(url)} | tar -xzf - -C ${quote(into)} --strip-components=1`, { timeout: RESTORE_TIMEOUT_S }, context);
	if (!result.ok) return { restored: false, error: result.error.message };
	return result.value.exitCode === 0 ? { restored: true } : { restored: false, error: `restore exited with ${result.value.exitCode}` };
}
