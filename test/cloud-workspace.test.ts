import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { DELTA_PREFIX, formatTarFailure, MAX_DELTA_BYTES, MAX_WORKSPACE_BYTES, restoreDelta, restoreWorkspace, saveDelta, saveWorkspace, sweepWorkspaceTokens, WORKSPACE_KEY, WORKSPACE_TOKEN_PREFIX, workspaceChanged } from "../src/cloud/workspace.ts";

const ok = <T>(value: T) => ({ ok: true as const, value });

function machine(size: number, commands: string[], tmpRepos: string[] = []) {
	return {
		exec: async (command: string, options?: { onOutput?: (text: string) => void }) => {
			commands.push(command);
			if (command.includes("printf '/tmp/%s")) options?.onOutput?.(tmpRepos.map((repo) => `${repo}\n`).join(""));
			return ok({ exitCode: 0 });
		},
		fileInfo: async (path: string) => ok({ name: "", path, kind: "file" as const, size, mtimeMs: 0 }),
		absolutePath: async (path: string) => ok(path),
		uploadFile: async () => ok({ size, parts: 1 }),
	} as never;
}

describe("saving the cloud workspace", () => {
	it("packs ~/cloud without its own tarball, stores it, and cleans up", async () => {
		const commands: string[] = [];
		const stored: string[] = [];
		const shares = { store: async (_m: unknown, path: string, size: number, key: string) => (stored.push(`${key} ${path} ${size}`), size) };
		expect(await saveWorkspace(machine(1234, commands), shares as never, "/Users/me")).toEqual({ saved: true, size: 1234 });
		expect(commands[0]).toContain("cloud/.tmp-repos"); // /tmp's repositories into their mirror first
		expect(commands[1]).toContain("touch cloud/.pi-term-saved.new && files > cloud/.pi-term-inventory.new");
		expect(commands[1]).toContain("tar --exclude=cloud/.pi-term-workspace.tgz --anchored --exclude=cloud/projects --exclude='cloud/.pi-term-removing.*' --exclude=cloud/.pi-term-snapshot --no-anchored --exclude=cloud/.pi-term-saved.new --exclude='cloud/.pi-term-delta*' --exclude='cloud/.pi-term-inventory*' -czf cloud/.pi-term-workspace.tgz cloud;");
		// Folder projects' copies are kept in R2 (src/projects/), not in ~/cloud's save.
		expect(commands[1]).toContain("-o -path cloud/projects -o");
		expect(commands[1]).toContain('rc=$?; if [ "$rc" -le 1 ]; then exit 0; fi;'); // tar's "changed as we read it" (its own tarball grows there) is not a failure
		// Stored: the marker and the list of files move into place, so the next save sees only later changes.
		expect(commands).toContain("cd '/Users/me' && mv -f cloud/.pi-term-saved.new cloud/.pi-term-saved && mv -f cloud/.pi-term-inventory.new cloud/.pi-term-inventory && rm -f cloud/.pi-term-delta");
		expect(stored).toEqual([`${WORKSPACE_KEY} /Users/me/cloud/.pi-term-workspace.tgz 1234`]);
		expect(commands.at(-1)).toBe("rm -f '/Users/me/cloud/.pi-term-workspace.tgz'");
	});

	it("keeps /tmp's git repositories in a mirror only saves write, swapped in whole", async () => {
		const commands: string[] = [];
		const result = await saveWorkspace(machine(10, commands, ["/tmp/ticker/pi-term"]), { store: async () => 10 } as never, "/Users/me");
		expect(result).toEqual({ saved: true, size: 10, kept: ["/tmp/ticker/pi-term"] });
		expect(commands[0]).toContain('dest=cloud/.tmp-repos/"$rel"');
		expect(commands[0]).toContain("--exclude=node_modules");
		expect(commands[0]).toContain('mv "$dest.new" "$dest"'); // never copied over in place
	});

	it("saves only when something changed since the last save", async () => {
		const answering = (output: string, ok = true) =>
			({
				exec: async (_command: string, options?: { onOutput?: (text: string) => void }) => {
					options?.onOutput?.(output);
					return ok ? { ok: true, value: { exitCode: 0 } } : { ok: false, error: { message: "offline" } };
				},
			}) as never;
		expect(await workspaceChanged(answering(""), "/Users/me")).toBe(false);
		expect(await workspaceChanged(answering("/Users/me/cloud/repo/a.ts\n"), "/Users/me")).toBe(true);
		expect(await workspaceChanged(answering("never\n"), "/Users/me")).toBe(true);
		expect(await workspaceChanged(answering("", false), "/Users/me")).toBe(true); // can't tell: save
	});

	it("stores what changed since the last save as a delta, and only that", async () => {
		const deltaMachine = (output: string, size: number, commands: string[]) =>
			({
				...(machine(size, commands) as object),
				exec: async (command: string, options?: { onOutput?: (text: string) => void }) => {
					commands.push(command);
					if (command.startsWith("cd ")) options?.onOutput?.(output);
					return ok({ exitCode: 0 });
				},
			}) as never;
		const stored: string[] = [];
		const shares = { store: async (_m: unknown, path: string, size: number, key: string) => (stored.push(`${key} ${path}`), size) };
		let commands: string[] = [];
		expect(await saveDelta(deltaMachine("packed\n", 10, commands), shares as never, "/Users/me", `${DELTA_PREFIX}1.tgz`)).toEqual({ saved: true, size: 10 });
		expect(stored).toEqual([`${DELTA_PREFIX}1.tgz /Users/me/cloud/.pi-term-delta.tgz`]);
		expect(commands[0]).toContain("--transform 's,^tmp/,cloud/.tmp-repos/,'"); // /tmp's repositories as their mirror paths
		expect(commands[0]).toContain("comm -23 cloud/.pi-term-inventory cloud/.pi-term-inventory.new > cloud/.pi-term-deleted"); // deletes too
		expect(commands).toContain("cd '/Users/me' && mv -f cloud/.pi-term-delta.new cloud/.pi-term-delta && mv -f cloud/.pi-term-inventory.new cloud/.pi-term-inventory");

		commands = [];
		expect(await saveDelta(deltaMachine("unchanged\n", 10, commands), shares as never, "/Users/me", "k")).toEqual({ saved: false, unchanged: true });
		expect(await saveDelta(deltaMachine("packed\n", MAX_DELTA_BYTES + 1, []), shares as never, "/Users/me", "k")).toMatchObject({ saved: false, tooBig: true });
		expect(stored).toHaveLength(1);
	});

	it("unpacks a delta over ~/cloud from its one-time URL", async () => {
		const commands: string[] = [];
		expect(await restoreDelta(machine(0, commands), "/Users/me", "https://w/runner/workspace/d")).toEqual({ restored: true });
		expect(commands[0]).toContain("curl -fsS 'https://w/runner/workspace/d' | tar -xzf - -C '/Users/me' || exit 3;");
		expect(commands[0]).toContain(`case "$gone" in *..*) ;; cloud/?*) rm -f -- "$gone" ;; esac`);
	});

	it("keeps the last one when the workspace grew too large", async () => {
		const commands: string[] = [];
		const result = await saveWorkspace(machine(MAX_WORKSPACE_BYTES + 1, commands), { store: async () => 0 } as never, "/Users/me");
		expect(result.saved).toBe(false);
		expect(result.error).toContain("over the 3 GB kept");
		expect(result.error).toContain('cloud_machine action "clean"');
		expect(commands.at(-1)).toContain("rm -f");
	});

	it("reports tar's real exit code, stderr tail, and free disk space when packing fails", async () => {
		const failing = {
			exec: async (command: string, options?: { onOutput?: (text: string) => void }) => {
				if (command.includes("-czf cloud/.pi-term-workspace.tgz")) {
					options?.onOutput?.("gzip: stdout: No space left on device\n__PI_TAR_FREE__=0\n");
					return ok({ exitCode: 2 });
				}
				return ok({ exitCode: 0 });
			},
			fileInfo: async () => ok({ name: "", path: "", kind: "file" as const, size: 0, mtimeMs: 0 }),
			absolutePath: async (path: string) => ok(path),
			uploadFile: async () => ok({ size: 0, parts: 1 }),
		} as never;
		const result = await saveWorkspace(failing, { store: async () => 0 } as never, "/Users/me");
		expect(result).toEqual({
			saved: false,
			error: "tar exited with 2 (0 MB free on disk): gzip: stdout: No space left on device",
		});
		expect(formatTarFailure(2, "line1\nline2\n__PI_TAR_FREE__=512000\n")).toBe("tar exited with 2 (500 MB free on disk): line1 | line2");
	});

	it("unpacks into ~/cloud from the one-time URL", async () => {
		const commands: string[] = [];
		expect(await restoreWorkspace(machine(0, commands), "/Users/me", "https://w/runner/workspace/t")).toEqual({ restored: true });
		expect(commands[0]).toBe("echo begun; set -o pipefail 2>/dev/null; curl -fsS 'https://w/runner/workspace/t' | tar -xzf - -C '/Users/me/cloud' --strip-components=1");
	});
});

describe("the workspace download", () => {
	const main = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
	beforeEach(() => {
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(main.provider);
			return { models, model: { provider: "faux", modelId: "tools" } };
		});
	});

	it("serves the saved tarball once per token", async () => {
		await env.FILES!.put(WORKSPACE_KEY, new Uint8Array([1, 2, 3]));
		const stub = env.AGENT.get(env.AGENT.idFromName("workspace"));
		const run = runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => unknown) => Promise<unknown>;
		await env.FILES!.put(`${DELTA_PREFIX}1.tgz`, new Uint8Array([4]));
		await run(stub, (_instance, state) => {
			state.storage.kv.put("workspace-token:tok", { expires: Date.now() + 60_000, key: WORKSPACE_KEY });
			state.storage.kv.put("workspace-token:delta", { expires: Date.now() + 60_000, key: `${DELTA_PREFIX}1.tgz` });
			// A token names only a saved copy or a delta, never another object in the bucket.
			state.storage.kv.put("workspace-token:other-key", { expires: Date.now() + 60_000, key: "files/secret" });
		});
		const first = await stub.fetch("https://agent/runner/workspace/tok");
		expect(first.status).toBe(200);
		expect([...new Uint8Array(await first.arrayBuffer())]).toEqual([1, 2, 3]);
		expect((await stub.fetch("https://agent/runner/workspace/tok")).status).toBe(404);
		expect([...new Uint8Array(await (await stub.fetch("https://agent/runner/workspace/delta")).arrayBuffer())]).toEqual([4]);
		expect((await stub.fetch("https://agent/runner/workspace/other-key")).status).toBe(404);
		expect((await stub.fetch("https://agent/runner/workspace/other")).status).toBe(404);
	});

	it("lets go of a token refused as expired, and sweeps those never fetched", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("workspace-tokens"));
		const run = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T) => Promise<T>;
		await run(stub, (_instance, state) => {
			const kv = state.storage.kv;
			kv.put("workspace-token:expired", { expires: Date.now() - 1, key: WORKSPACE_KEY });
			kv.put("workspace-token:bare", Date.now() + 60_000);
		});
		expect((await stub.fetch("https://agent/runner/workspace/expired")).status).toBe(404);
		expect((await stub.fetch("https://agent/runner/workspace/bare")).status).toBe(404);
		const left = await run(stub, (_instance, state) => {
			const kv = state.storage.kv;
			const now = Date.now();
			const keys = () => Array.from(kv.list({ prefix: WORKSPACE_TOKEN_PREFIX }), ([key]) => key).sort();
			const refused = keys();
			kv.put("workspace-token:stale", { expires: now - 60_000, key: WORKSPACE_KEY });
			kv.put("workspace-token:old-bare", now - 60_000);
			kv.put("workspace-token:live", { expires: now + 60_000, key: WORKSPACE_KEY });
			kv.put("project-token:x", { expires: now - 60_000 });
			return { refused, swept: sweepWorkspaceTokens(kv, now), kept: keys(), other: kv.get("project-token:x") !== undefined };
		});
		expect(left).toEqual({ refused: [], swept: 2, kept: ["workspace-token:live"], other: true });
	});
});
