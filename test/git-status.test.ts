import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { MAX_CHANGES, parseStatus } from "../src/git-status.ts";
import type { CallFrame, RunnerHello } from "../src/runner/protocol.ts";
import { openRunnerSocket, waitForRunner } from "./helpers.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });

beforeEach(() => {
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model: { provider: "faux", modelId: "tools" } };
	});
});

const STATUS = [
	"# toplevel /Users/test/code/pi-term",
	"# branch.oid 2837d5f0000000000000000000000000000000000",
	"# branch.head main",
	"# branch.upstream origin/main",
	"# branch.ab +2 -1",
	"1 .M N... 100644 100644 100644 aaa bbb src/agent-do.ts",
	"1 A. N... 000000 100644 100644 000 ccc src/new file.ts",
	"2 R. N... 100644 100644 100644 ddd eee R100 docs/new.md\tdocs/old.md",
	"u UU N... 100644 100644 100644 100644 fff ggg hhh conflict.md",
	"? notes/scratch.txt",
	"",
].join("\n");

it("parses branch, ahead/behind, and each kind of change", () => {
	expect(parseStatus(STATUS, "~/code/pi-term")).toEqual({
		path: "~/code/pi-term",
		branch: "main",
		upstream: "origin/main",
		ahead: 2,
		behind: 1,
		changes: [
			{ code: "M", path: "src/agent-do.ts" },
			{ code: "A", path: "src/new file.ts" },
			{ code: "R", path: "docs/new.md" },
			{ code: "UUU", path: "conflict.md" },
			{ code: "?", path: "notes/scratch.txt" },
		],
		more: false,
	});
	expect(parseStatus("# branch.head (detached)\n", "x").branch).toBeUndefined();
	const many = Array.from({ length: MAX_CHANGES + 5 }, (_, i) => `? f${i}`).join("\n");
	expect(parseStatus(many, "x")).toMatchObject({ more: true, changes: { length: MAX_CHANGES } });
});

it("reports the repos in the agent's folders on the connected machine, each once", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("git-bar"));
	expect(await (await stub.fetch("https://agent/git")).json()).toEqual({ machine: null, repos: [] });

	const socket = await openRunnerSocket(stub, "mac");
	const commands: string[] = [];
	socket.addEventListener("message", (event) => {
		const frame = JSON.parse(event.data as string) as CallFrame;
		if (frame.type !== "call" || frame.method !== "exec") return;
		const [command, options] = frame.args as [string, { cwd?: string }];
		commands.push(command);
		// Like the real runner: a command must start in a granted folder, never the home folder.
		const where = options?.cwd ?? frame.cwd;
		if (!["/Users/test/notes", "/Users/test/code/pi-term", "/Users/test/code/pi-term/docs"].includes(where)) {
			socket.send(JSON.stringify({ type: "result", id: frame.id, ok: false, error: { kind: "exec", code: "spawn_error", message: `not granted: ${where}` } }));
			return;
		}
		// ~/notes is not a repo; both code folders are in the same one.
		const inRepo = where.startsWith("/Users/test/code/pi-term");
		if (inRepo) socket.send(JSON.stringify({ type: "output", id: frame.id, text: STATUS }));
		socket.send(JSON.stringify({ type: "result", id: frame.id, ok: true, value: { exitCode: inRepo ? 0 : 1 } }));
	});
	const hello: RunnerHello = {
		type: "hello",
		runnerId: "mac",
		hostname: "git-mac",
		platform: "darwin",
		home: "/Users/test",
		version: "test",
		access: {
			folders: [
				{ path: "~/notes", access: "read-write" },
				{ path: "~/code/pi-term", access: "read-write" },
				{ path: "~/code/pi-term/docs", access: "read" },
			],
		},
	};
	socket.send(JSON.stringify(hello));
	await waitForRunner(stub, hello.hostname);

	const body = (await (await stub.fetch("https://agent/git")).json()) as { machine: string; repos: { path: string; branch: string; changes: unknown[] }[] };
	expect(body.machine).toBe("git-mac");
	expect(body.repos).toHaveLength(1);
	expect(body.repos[0]).toMatchObject({ path: "~/code/pi-term", branch: "main", ahead: 2, behind: 1 });
	expect(body.repos[0].changes).toHaveLength(5);
	expect(commands).toHaveLength(3);
	expect(commands.every((c) => c.includes("--no-optional-locks"))).toBe(true);
});
