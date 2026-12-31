import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { onlyLooks, type PastCall, repeatAdvice, timesFailed } from "../src/tool-failures/guard.ts";
import { failureKind, type ResultLike } from "../src/tool-failures/kinds.ts";
import { USAGE_KEEP_MS } from "../src/usage/ledger.ts";
import { ToolLedger } from "../src/usage/tools.ts";
import { fakeRunner } from "./helpers.ts";

const threw = (message: string, code = "tool_error"): ResultLike => ({ isError: true, output: [], diagnostics: [{ severity: "error", code, message }] });
const said = (text: string): ResultLike => ({ isError: true, output: [{ type: "text", text }] });
const exited = (code: number, output: string): ResultLike => ({ isError: true, output: [{ type: "text", text: output }], diagnostics: [{ severity: "error", code: "exit_code", message: `Command exited with code ${code}` }] });
const ok: ResultLike = { isError: false, output: [{ type: "text", text: "fine" }] };
const on = (result: ResultLike, machine: string): ResultLike => ({ ...result, diagnostics: [...(result.diagnostics ?? []), { severity: "info", code: "machine", message: `Ran on ${machine}.` }] });
const bash = (command: string, result: ResultLike): PastCall => ({ name: "bash", args: { command }, result });
const edit = (path: string, oldText: string, result: ResultLike): PastCall => ({ name: "edit", args: { path, edits: [{ oldText, newText: "x" }] }, result });
/** How many times the last call has failed this way, each call a round of its own, oldest first. */
const times = (...calls: PastCall[]) => timesFailed(calls.at(-1)!, calls.slice(0, -1).reverse().map((call) => [call]))?.times;

describe("the kind of a failure", () => {
	it("reads the harness's codes and the common errors, and is never the error's own words", () => {
		const kinds: [ResultLike, string | undefined][] = [
			[ok, undefined],
			[threw("Tool x is not available", "tool_unavailable"), "unknown_tool"],
			[threw('Validation failed for tool "edit":\n  - path: required', "invalid_arguments"), "invalid_arguments"],
			[threw("Tool call blocked: The user denied this (push code).", "blocked"), "denied"],
			[threw("Tool call blocked: No answer from the user within 30 min", "blocked"), "unanswered"],
			[threw("Tool bash was aborted", "aborted"), undefined],
			[threw("Tool bash was interrupted and may have partially run", "interrupted"), "interrupted"],
			[exited(1, ""), undefined],
			[exited(1, "2 tests failed"), "command_failed"],
			[exited(127, "zsh: command not found: foo"), "command_missing"],
			[threw("Command timed out after 20 seconds"), "timeout"],
			[threw('The machine "mac" is offline (the Mac may be asleep or disconnected).'), "offline"],
			[threw("This session's checkout at /work/a on the cloud machine could not be prepared (exit 128). Tell the user."), "checkout"],
			[threw("This session's checkout cannot be prepared on the cloud machine: no folder"), "checkout"],
			[threw("Could not find the exact text in a.ts. The old text must match exactly"), "text_not_found"],
			[threw("Found 3 occurrences of the text in a.ts. The text must be unique."), "text_not_unique"],
			[threw("Could not edit file: a.ts. Error code: not_found."), "not_found"],
			[said("Notes can be at most 8,000 characters; these are 9,100."), "too_large"],
			[said("example refused PiTerm's credentials (HTTP 401). Ask the user to sign in again"), "signed_out"],
			[said("Something private went wrong"), "other"],
		];
		for (const [result, kind] of kinds) expect(failureKind(result), JSON.stringify(result)).toBe(kind);
	});
});

describe("failing the same way", () => {
	const missing = (path: string) => threw(`Could not find the exact text in ${path}. The old text must match exactly including all whitespace and newlines.`);

	it("counts the very same command failing with the same output, whatever its times and ids", () => {
		const failed = (ms: number) => bash("npm run build", exited(2, `error in 3f9a2bc81d after ${ms} ms`));
		expect(times(failed(10))).toBe(1);
		expect(times(failed(10), failed(12), failed(900))).toBe(3);
		// Looking about in between changes nothing.
		expect(times(failed(10), bash("git status && ls src", ok), failed(12))).toBe(2);
	});

	it("leaves ordinary work alone: another command, another output, a fix in between, a search with no match, a wait", () => {
		const test = bash("npm test", exited(1, "1 failed: adds numbers"));
		expect(times(test, bash("npm test -- adds", exited(1, "1 failed: adds numbers")))).toBe(1);
		expect(times(test, bash("npm test", exited(1, "1 failed: takes numbers away")))).toBe(1);
		expect(times(test, edit("a.ts", "a", ok), test)).toBe(1);
		expect(times(test, bash("sed -i '' s/a/b/ a.ts", ok), test)).toBe(1);
		expect(times(test, bash("npm test", ok), test)).toBe(1);
		const grep = bash("grep -r thing src", exited(1, ""));
		expect(times(grep, grep)).toBeUndefined();
		const checks = bash("gh pr checks 12", exited(8, "build pending"));
		expect(times(checks, checks, checks)).toBeUndefined();
	});

	it("counts another try at the same file with the same error, and not another file", () => {
		expect(times(edit("a.ts", "one", missing("a.ts")), edit("a.ts", "two", missing("a.ts")))).toBe(2);
		expect(times(edit("a.ts", "one", missing("a.ts")), edit("b.ts", "one", missing("b.ts")))).toBe(1);
		expect(times(edit("a.ts", "one", missing("a.ts")), edit("a.ts", "two", ok), edit("a.ts", "three", missing("a.ts")))).toBe(1);
		// Looking for one file after another.
		const read = (path: string): PastCall => ({ name: "read", args: { path }, result: threw("File not found") });
		expect(times(read("a"), read("b"))).toBe(1);
		expect(times(read("a"), read("a"))).toBe(2);
	});

	it("counts any call the machine can't take, until one works there or the chat moves", () => {
		const unprepared = threw("This session's checkout at /work/a on the cloud machine could not be prepared (exit 128).");
		const tries = [bash("ls", unprepared), bash("git status", unprepared), { name: "read", args: { path: "a" }, result: unprepared }];
		expect(times(...tries)).toBe(3);
		expect(times(...tries, bash("ls", ok), bash("ls", unprepared))).toBe(1);
		expect(times(...tries, { name: "use_machine", args: { machine: "primary" }, result: ok }, bash("ls", unprepared))).toBe(1);
	});

	it("starts again on another machine, and counts calls made side by side once", () => {
		const failed = bash("make", exited(2, "no rule"));
		expect(times({ ...failed, result: on(failed.result, "the cloud machine") }, { ...failed, result: on(failed.result, "the user's computer") })).toBe(1);
		expect(timesFailed(failed, [[failed, failed, failed]])?.times).toBe(2);
	});

	it("advises at two, says what to do where it can, and says to stop at four", () => {
		expect(repeatAdvice("other", 1)).toBeUndefined();
		expect(repeatAdvice("other", 2)).toBe("This has now failed the same way 2 times in a row. Don't repeat it as it is. Change the approach, or tell the user what is blocking.");
		expect(repeatAdvice("text_not_found", 3)).toContain("Read those lines of the file again");
		expect(repeatAdvice("text_not_found", 4)).toContain("Stop trying it: tell the user");
	});

	it("tells a command that only looks from one that may change something", () => {
		for (const command of ["git status", "cd src && ls | grep a 2>/dev/null", "cat a 2>&1"]) expect(onlyLooks(command), command).toBe(true);
		for (const command of ["echo a > b", "ls $(make)", "git commit -m a", "npm i", "ls && rm a"]) expect(onlyLooks(command), command).toBe(false);
	});
});

describe("the ledger", () => {
	const NOW = Date.UTC(2026, 9, 17, 12);
	const DAY = 86_400_000;

	it("counts calls and failures by day, tool and kind, names the commonest, and lets old days go", async () => {
		await runInDurableObject(env.STORAGE_PROBE.get(env.STORAGE_PROBE.newUniqueId()), (_instance, state) => {
			const ledger = new ToolLedger(state.storage, () => "UTC");
			ledger.record("bash", undefined, NOW - 2 * DAY);
			ledger.record("bash", "timeout", NOW - DAY);
			ledger.record("bash", "timeout", NOW);
			ledger.record("edit", "text_not_found", NOW);
			// A name the model made up is its own words: not kept.
			ledger.record("a private thought", "unknown_tool", NOW);
			expect(ledger.report("2026-10-15", "2026-10-17")).toEqual({
				calls: 5,
				failed: 4,
				kinds: [
					{ tool: "bash", kind: "timeout", label: "Timed out", count: 2, lastAt: NOW },
					{ tool: "?", kind: "unknown_tool", label: "No such tool", count: 1, lastAt: NOW },
					{ tool: "edit", kind: "text_not_found", label: "Text to replace not found", count: 1, lastAt: NOW },
				],
			});
			expect(ledger.report("2026-10-17", "2026-10-17")).toMatchObject({ calls: 3, failed: 3 });
			expect(JSON.stringify(state.storage.sql.exec("SELECT * FROM tool_calls").toArray())).not.toContain("private");
			new ToolLedger(state.storage, () => "UTC").prune(NOW - DAY / 2 + USAGE_KEEP_MS);
			expect(ledger.report("2026-10-01", "2026-10-31")).toMatchObject({ calls: 3 });
		});
	});
});

describe("in a chat", () => {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
	beforeEach(() => {
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(faux.provider);
			return { models, model: { provider: "faux", modelId: "chat" }, jobModel: { provider: "faux", modelId: "chat" }, fallbacks: [] };
		});
	});
	const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any) => Promise<T>) => Promise<T>;
	const ask = async (stub: DurableObjectStub, text: string, path = "/submit") => {
		const { submissionId } = (await (await stub.fetch(`https://agent${path}`, { method: "POST", body: JSON.stringify({ text }) })).json()) as { submissionId: string };
		await stub.fetch(`https://agent/wait?submission=${submissionId}`);
		await inside(stub, (instance) => instance.harness.waitForIdle(BACKGROUND_CONTEXT));
	};
	const run = (command: string) => () => fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" });
	/** The tool results the model has seen, each as its text. */
	let seen: string[] = [];
	const answer = (context: any) => {
		seen = context.messages.filter((m: any) => m.role === "toolResult").map((m: any) => m.content.map((c: any) => c.text ?? "").join("\n"));
		return fauxAssistantMessage("Done.");
	};

	it.each([
		["the main chat", undefined],
		["a dedicated agent", { name: "Builder", avatar: "🔧", purpose: "Build things", model: { provider: "faux", modelId: "chat" }, extensions: ["machine"] }],
	])("adds the line to the second failure only, starts again at the user's next message, and counts them all: %s", async (label, agent) => {
		const stub = env.AGENT.get(env.AGENT.idFromName(`tool-failures-${label}`));
		await fakeRunner(stub, { onCall: (call, send) => send({ type: "result", id: call.id, ok: true, value: { exitCode: 3 } }) });
		let path = "/submit";
		if (agent !== undefined) {
			const known = (await inside(stub, async (instance) => [...instance.agentOffer.extensions])) as string[];
			const files = known.find((name) => /coding|files|machine/i.test(name));
			const made = await stub.fetch("https://agent/agents", { method: "POST", body: JSON.stringify({ ...agent, extensions: [files] }) });
			expect(made.status, await made.clone().text()).toBe(201);
			path = `/submit?conversation=${((await made.json()) as { conversationId: number }).conversationId}`;
		}
		faux.setResponses([run("make"), run("make"), run("make other"), answer]);
		await ask(stub, "build it", path);
		expect(seen).toHaveLength(3);
		expect(seen.map((text) => text.includes("failed the same way"))).toEqual([false, true, false]);
		expect(seen[1]).toContain("[warn] This has now failed the same way 2 times in a row.");
		faux.setResponses([run("make"), answer]);
		await ask(stub, "try again", path);
		expect(seen.at(-1)).not.toContain("failed the same way");
		const report = (await (await stub.fetch("https://agent/usage?days=7")).json()) as any;
		expect(report.tools).toMatchObject({ calls: 4, failed: 4, kinds: [{ tool: "bash", kind: "command_failed", count: 4 }] });
	});
});
