import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import type { CallFrame, FromRunner, RunnerHello } from "../src/runner/protocol.ts";
import { openRunnerSocket, waitForRunner } from "./helpers.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });

const MAC: RunnerHello = {
	type: "hello",
	runnerId: "mac",
	hostname: "claude-mac",
	platform: "darwin",
	home: "/Users/test",
	version: "test",
	defaultCwd: "/Users/test/workspace",
	access: {
		folders: [
			{ path: "~/workspace", access: "read-write" },
			{ path: "~/code/pi-term", access: "read" },
			{ path: "~/code/pi-term/scratch", access: "read-write" },
		],
	},
};

const mark = (event: object) => `@@PI ${JSON.stringify(event)}\n`;

beforeEach(() => {
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model: { provider: "faux", modelId: "tools" } };
	});
});

/** A Mac whose `exec` answers with `output` (in two chunks, split mid-line) and exit code 0. */
async function mac(stub: DurableObjectStub, output: string) {
	const socket = await openRunnerSocket(stub, "mac");
	const commands: string[] = [];
	const cwds: string[] = [];
	const send = (frame: FromRunner) => socket.send(JSON.stringify(frame));
	socket.addEventListener("message", (event) => {
		const frame = JSON.parse(event.data as string) as CallFrame;
		if (frame.type !== "call" || frame.method !== "exec") return;
		commands.push(frame.args[0] as string);
		cwds.push(frame.cwd);
		const half = Math.floor(output.length / 2);
		send({ type: "output", id: frame.id, text: output.slice(0, half) });
		send({ type: "output", id: frame.id, text: output.slice(half) });
		send({ type: "result", id: frame.id, ok: true, value: { exitCode: 0 } });
	});
	send(MAC);
	await waitForRunner(stub, MAC.hostname);
	return Object.assign(commands, { cwds });
}

/** Runs one claude_code call and returns the tool result the model saw next. */
async function toolResult(stub: DurableObjectStub, args: Record<string, string | number>) {
	let seen: { content: { text?: string }[]; isError?: boolean } | undefined;
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("claude_code", args)], { stopReason: "toolUse" }),
		(context) => {
			seen = (context.messages as { role: string }[]).findLast((m) => m.role === "toolResult") as typeof seen;
			return fauxAssistantMessage("done");
		},
	]);
	const { submissionId } = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "go" }) })).json()) as { submissionId: number };
	await stub.fetch(`https://agent/wait?submission=${submissionId}`);
	return { text: seen?.content.map((c) => c.text ?? "").join("") ?? "", isError: seen?.isError };
}

describe("claude_code", () => {
	it("runs Claude Code in the folder on the Mac and reports its result, refusals, session and changes", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("claude-code-run"));
		const commands = await mac(
			stub,
			mark({ t: "init", session: "sess-1", model: "claude-opus-5-5", apiKeySource: "none" }) +
				mark({ t: "tool", name: "Edit", on: "src/a.ts" }) +
				mark({ t: "result", subtype: "success", isError: false, text: "Fixed the bug; tests pass.", session: "sess-1", turns: 5, denials: ["Bash: git push origin fix"] }) +
				mark({ t: "status" }) +
				" M src/a.ts\n",
		);
		const { text, isError } = await toolResult(stub, { task: "Fix the bug", folder: "~/workspace/app" });
		expect(isError).toBeFalsy();
		expect(text).toContain("Claude Code in /Users/test/workspace/app (edit). Finished in 5 turns.");
		expect(text).toContain("Session: sess-1");
		expect(text).toContain("Fixed the bug; tests pass.");
		expect(text).toContain("- Bash: git push origin fix");
		expect(text).toContain(" M src/a.ts");
		expect(commands).toHaveLength(1);
		expect(commands.cwds).toEqual(["/Users/test/workspace/app"]);
		expect(commands[0]).toContain("cd '/Users/test/workspace/app'");
		expect(commands[0]).toContain("claude -p");
	});

	it("says when it hit the turn limit, so the agent can resume", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("claude-code-turns"));
		await mac(stub, mark({ t: "init", session: "s2" }) + mark({ t: "result", subtype: "error_max_turns", isError: true, text: "", session: "s2", turns: 60, denials: [] }));
		const { text, isError } = await toolResult(stub, { task: "Big job" });
		expect(isError).toBe(true);
		expect(text).toContain("stopped at the turn limit");
		expect(text).toContain("Session: s2");
	});

	it("passes on why Claude Code could not start", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("claude-code-auth"));
		await mac(stub, mark({ t: "fail", why: "Claude Code on the Mac is not signed in; run claude, then /login, on the Mac" }));
		const { text, isError } = await toolResult(stub, { task: "x" });
		expect(isError).toBe(true);
		expect(text).toBe("Claude Code could not run: Claude Code on the Mac is not signed in; run claude, then /login, on the Mac.");
	});

	it("refuses edits in read-only folders and paths with .., and leaves other folders for the runner to check", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("claude-code-folders"));
		const commands = await mac(stub, "");
		const sneaky = await toolResult(stub, { task: "x", folder: "~/workspace/../.ssh" });
		expect(sneaky.text).toContain('can\'t contain ".."');
		const readOnly = await toolResult(stub, { task: "x", folder: "~/code/pi-term" });
		expect(readOnly.text).toContain("read-only for the agent on the Mac");
		expect([...commands]).toEqual([]);
		// A read-write grant inside a read-only one allows edits there, as on the runner.
		await toolResult(stub, { task: "x", folder: "~/code/pi-term/scratch/a" });
		await toolResult(stub, { task: "x", folder: "/etc" });
		expect(commands.cwds).toEqual(["/Users/test/code/pi-term/scratch/a", "/etc"]);
	});

	it("never runs on a Mac the user restricted, though it is connected", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("claude-code-restricted"));
		const commands = await mac(stub, mark({ t: "result", ok: true, text: "done" }));
		const restricted = await stub.fetch("https://agent/runner-tokens", { method: "PATCH", body: JSON.stringify({ runnerId: "mac", preset: "restricted" }) });
		expect(restricted.status).toBe(200);
		const { isError } = await toolResult(stub, { task: "x" });
		expect(isError).toBe(true);
		expect(commands).toHaveLength(0);
	});

	it("doesn't run anywhere else while the Mac is offline", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("claude-code-offline"));
		const { text, isError } = await toolResult(stub, { task: "x" });
		expect(isError).toBe(true);
		expect(text).toContain("The Mac is offline");
	});
});
