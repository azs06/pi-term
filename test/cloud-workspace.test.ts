import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { MAX_WORKSPACE_BYTES, restoreWorkspace, saveWorkspace, WORKSPACE_KEY, workspaceChanged } from "../src/cloud/workspace.ts";

const ok = <T>(value: T) => ({ ok: true as const, value });

function machine(size: number, commands: string[], tmpRepos: string[] = []) {
	return {
		exec: async (command: string, options?: { onOutput?: (text: string) => void }) => {
			commands.push(command);
			if (command.startsWith("find /tmp/")) options?.onOutput?.(tmpRepos.map((repo) => `${repo}\n`).join(""));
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
		expect(commands[0]).toContain("find /tmp/"); // repositories left in /tmp first
		expect(commands[1]).toBe(
			"cd '/Users/me' && rm -f '/Users/me/cloud/.pi-term-workspace.tgz' && touch 'cloud/.pi-term-saved.new' && tar --exclude='cloud/.pi-term-workspace.tgz' --exclude='cloud/.pi-term-saved.new' -czf '/Users/me/cloud/.pi-term-workspace.tgz' cloud",
		);
		// Stored: the marker moves into place, so the next save sees only later changes.
		expect(commands).toContain("mv -f '/Users/me/cloud/.pi-term-saved.new' '/Users/me/cloud/.pi-term-saved'");
		expect(stored).toEqual([`${WORKSPACE_KEY} /Users/me/cloud/.pi-term-workspace.tgz 1234`]);
		expect(commands.at(-1)).toBe("rm -f '/Users/me/cloud/.pi-term-workspace.tgz'");
	});

	it("copies git repositories left in /tmp under ~/cloud first, so the save keeps them", async () => {
		const commands: string[] = [];
		const result = await saveWorkspace(machine(10, commands, ["/tmp/ticker/pi-term"]), { store: async () => 10 } as never, "/Users/me");
		expect(result).toEqual({ saved: true, size: 10, kept: ["/tmp/ticker/pi-term"] });
		expect(commands[0]).toContain("'/Users/me/cloud/tmp'");
		expect(commands[0]).toContain("--exclude=node_modules");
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

	it("keeps the last one when the workspace grew too large", async () => {
		const commands: string[] = [];
		const result = await saveWorkspace(machine(MAX_WORKSPACE_BYTES + 1, commands), { store: async () => 0 } as never, "/Users/me");
		expect(result.saved).toBe(false);
		expect(result.error).toContain("over the 3 GB kept");
		expect(commands.at(-1)).toContain("rm -f");
	});

	it("unpacks into ~/cloud from the one-time URL", async () => {
		const commands: string[] = [];
		expect(await restoreWorkspace(machine(0, commands), "/Users/me", "https://w/runner/workspace/t")).toEqual({ restored: true });
		expect(commands[0]).toBe("set -o pipefail 2>/dev/null; curl -fsS 'https://w/runner/workspace/t' | tar -xzf - -C '/Users/me/cloud' --strip-components=1");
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
		await run(stub, (_instance, state) => state.storage.kv.put("workspace-token:tok", Date.now() + 60_000));
		const first = await stub.fetch("https://agent/runner/workspace/tok");
		expect(first.status).toBe(200);
		expect([...new Uint8Array(await first.arrayBuffer())]).toEqual([1, 2, 3]);
		expect((await stub.fetch("https://agent/runner/workspace/tok")).status).toBe(404);
		expect((await stub.fetch("https://agent/runner/workspace/other")).status).toBe(404);
	});
});
