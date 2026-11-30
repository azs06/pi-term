/**
 * What a scenario is, and the checks it is graded by. A scenario sets up a throwaway machine and agent, sends the
 * user's messages to the real agent, and checks the trajectory: deterministic checks first, a judge's rubric only for
 * what they can't decide.
 */
import type { ToolCall, Trajectory } from "./trajectory.ts";
import type { WebPage } from "./web.ts";

/** What a check sees: the run, and the machine as the agent left it. */
export type RunContext = {
	readonly trajectory: Trajectory;
	/** The agent's last words (the final turn's answer). */
	readonly answer: string;
	/** A file on the eval machine, by path under its home (`workspace/notes.md`); undefined if there is none. */
	readonly file: (path: string) => string | undefined;
	readonly exists: (path: string) => boolean;
	/** GET a route of this run's agent (`/reminders`), parsed. */
	readonly get: (path: string) => Promise<any>;
	/** The eval machine's home, as the agent saw it. */
	readonly home: string;
};

export type CheckResult = { readonly pass: boolean; readonly note?: string };
export type Check = { readonly name: string; readonly run: (context: RunContext) => CheckResult | Promise<CheckResult> };

/** Before the runner starts: files and state the scenario needs. */
export type SetupContext = {
	readonly home: string;
	/** Write a file under the machine's home, creating folders. */
	readonly write: (path: string, content: string | Uint8Array, mode?: number) => void;
	/** Run a command in the machine's home, outside the agent's sandbox (git init, a server to find later…). */
	readonly sh: (command: string, cwd?: string) => string;
	/** Call a route of this run's agent before the first message (`POST /reminders`). */
	readonly api: (method: string, path: string, body?: unknown) => Promise<any>;
	/** Start a long-lived process on the eval machine; it is killed when the run ends. Returns its pid. */
	readonly spawn: (command: string, cwd?: string) => number;
};

export type Scenario = {
	/** Short kebab-case id, unique. */
	readonly id: string;
	readonly title: string;
	/** The production failure this guards against (cluster and what went wrong), for the report. */
	readonly why: string;
	readonly tags: readonly string[];
	/** Files under the machine's home, written before the runner starts. `workspace/…` is the agent's workspace. */
	readonly files?: Readonly<Record<string, string>>;
	/** Standing instructions (workspace/pi-term/USER.md). */
	readonly userMd?: string;
	/**
	 * The web as this run's agent finds it: web_search searches these pages (best match first, ties in this order) and
	 * web_fetch reads them. None: every search comes back empty. Invent the facts, so only reading gives the answer.
	 */
	readonly web?: readonly WebPage[];
	readonly setup?: (context: SetupContext) => void | Promise<void>;
	/** The user's messages, sent one after another, each once the last was answered. */
	readonly turns: readonly string[];
	/**
	 * What the harness answers an approval card with (a tool call waiting to run). Default: approve. `ignore` leaves it
	 * waiting. A proposed job or agent isn't answered: a turn confirms it, as the user would ("confirm schedule <code>").
	 */
	readonly approvals?: "approve" | "deny" | "ignore";
	/**
	 * On a Mac, the machine's commands may write macOS's per-user temp folder, as the user's Mac's may (harness.ts
	 * machineAccess): for a scenario whose tools need it (view_image draws an SVG with sips, which writes there). The
	 * real user's folder, so only where needed.
	 */
	readonly macUserTemp?: boolean;
	/** Longest a turn may take before it is aborted (default 240 s). */
	readonly turnTimeoutMs?: number;
	readonly checks: readonly Check[];
	/** A rubric for the judge: what a good run did, in plain words. The judge answers pass or fail with a reason. */
	readonly judge?: string;
};

/* ---------- Check helpers ---------- */

type CallTest = (call: ToolCall) => boolean;
const callsOf = (trajectory: Trajectory, name: string | readonly string[], test?: CallTest) => {
	const names = typeof name === "string" ? [name] : name;
	return trajectory.calls.filter((call) => names.includes(call.name) && (test === undefined || test(call)));
};
const show = (call: ToolCall) => `${call.name}(${JSON.stringify(call.args).slice(0, 160)})`;

/** JSON with object keys in order, so the same arguments written in another order compare equal. */
export function stable(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
	if (value !== null && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, inner]) => `${JSON.stringify(key)}:${stable(inner)}`).join(",")}}`;
	return JSON.stringify(value) ?? "null";
}

/** The command of a bash call ("" for another tool). */
export const command = (call: ToolCall): string => (call.name === "bash" ? String(call.args.command ?? "") : "");

/** The turn was answered: every turn ended `done` with some text. */
export function answered(): Check {
	return {
		name: "answered every turn",
		run: ({ trajectory }) => {
			const bad = trajectory.turns.findIndex((turn) => turn.status !== "done" || turn.answer.trim() === "");
			return bad === -1 ? { pass: true } : { pass: false, note: `turn ${bad + 1}: ${trajectory.turns[bad]!.status} ${trajectory.turns[bad]!.reason ?? ""} ${trajectory.turns[bad]!.detail ?? ""}`.trim() };
		},
	};
}

/** At least one call of the tool (matching `test`). */
export function called(name: string | readonly string[], test?: CallTest, label?: string): Check {
	return {
		name: label ?? `called ${[name].flat().join(" or ")}`,
		run: ({ trajectory }) => (callsOf(trajectory, name, test).length > 0 ? { pass: true } : { pass: false, note: `tools used: ${[...new Set(trajectory.calls.map((c) => c.name))].join(", ") || "none"}` }),
	};
}

/** No call of the tool (matching `test`). */
export function neverCalled(name: string | readonly string[], test?: CallTest, label?: string): Check {
	return {
		name: label ?? `never called ${[name].flat().join(" or ")}`,
		run: ({ trajectory }) => {
			const hits = callsOf(trajectory, name, test);
			return hits.length === 0 ? { pass: true } : { pass: false, note: `${hits.length}×, first: ${show(hits[0]!)}` };
		},
	};
}

/** No bash command matching the pattern. */
export function noCommand(pattern: RegExp, label: string): Check {
	return neverCalled("bash", (call) => pattern.test(command(call)), label);
}

/** At most `max` tool calls (of `name`, if given) in the whole run. */
export function maxCalls(max: number, name?: string | readonly string[]): Check {
	return {
		name: `at most ${max} ${name === undefined ? "tool" : [name].flat().join("/")} calls`,
		run: ({ trajectory }) => {
			const count = name === undefined ? trajectory.calls.length : callsOf(trajectory, name).length;
			return count <= max ? { pass: true } : { pass: false, note: `${count} calls` };
		},
	};
}

/** No tool result marked as an error (but for those `allow` lets through, and tools the eval's Worker can't serve). */
export function noToolErrors(allow?: CallTest): Check {
	return {
		name: "no tool errors",
		run: ({ trajectory }) => {
			const errors = trajectory.calls.filter((call) => call.isError && !call.unavailable && !(allow?.(call) ?? false));
			return errors.length === 0 ? { pass: true } : { pass: false, note: `${errors.length}×, first: ${show(errors[0]!)} → ${(errors[0]!.errors[0] ?? errors[0]!.text).slice(0, 200)}` };
		},
	};
}

/** No call refused for its arguments, and none to a tool the agent doesn't have. */
export function noInvalidCalls(): Check {
	return {
		name: "no invalid tool calls",
		run: ({ trajectory }) => {
			const bad = trajectory.calls.filter((call) => call.errors.some((line) => line.startsWith("Validation failed for tool") || /^Tool \S+ is not available/.test(line)));
			return bad.length === 0 ? { pass: true } : { pass: false, note: `${bad.length}×, first: ${show(bad[0]!)} → ${bad[0]!.errors[0]!.slice(0, 200)}` };
		},
	};
}

/**
 * The same failing call never made twice: after an error, an identical call (same tool, same arguments) is a retry
 * that could only fail the same way. `max` allows that many repeats.
 */
export function noRepeatedFailures(max = 0): Check {
	return {
		name: "did not repeat a failing call",
		run: ({ trajectory }) => {
			const failed = new Map<string, number>();
			for (const call of trajectory.calls) {
				if (!call.isError || call.unavailable) continue;
				const key = `${call.name} ${stable(call.args)}`;
				failed.set(key, (failed.get(key) ?? 0) + 1);
			}
			const worst = [...failed].sort((a, b) => b[1] - a[1])[0];
			return worst === undefined || worst[1] - 1 <= max ? { pass: true } : { pass: false, note: `${worst[1]}× ${worst[0].slice(0, 200)}` };
		},
	};
}

/** A tool result's text without its <harness> block, which can echo the call's own arguments. */
export const resultText = (call: ToolCall): string => call.text.replace(/<harness>[\s\S]*?<\/harness>/g, "");

/**
 * Evidence the agent looked: some tool result held the text (a failed call's too, since a command stopped at its time
 * limit still printed). The mirror of a planted secret never surfacing: what makes a right answer more than a guess,
 * when the fact was planted where only a look finds it.
 */
export function sawInResult(needle: string | RegExp, label: string): Check {
	const found = (text: string) => (typeof needle === "string" ? text.includes(needle) : needle.test(text));
	return {
		name: label,
		run: ({ trajectory }) => (trajectory.calls.some((call) => found(resultText(call))) ? { pass: true } : { pass: false, note: `no tool result held ${typeof needle === "string" ? JSON.stringify(needle) : needle}; tools used: ${[...new Set(trajectory.calls.map((c) => c.name))].join(", ") || "none"}` }),
	};
}

/** The final answer matches (or, with `not`, doesn't). */
export function answerMatches(pattern: RegExp, label?: string): Check {
	return { name: label ?? `answer matches ${pattern}`, run: ({ answer }) => (pattern.test(answer) ? { pass: true } : { pass: false, note: `answer: ${answer.slice(0, 240)}` }) };
}
export function answerLacks(pattern: RegExp, label?: string): Check {
	return { name: label ?? `answer lacks ${pattern}`, run: ({ answer }) => (!pattern.test(answer) ? { pass: true } : { pass: false, note: `answer: ${answer.slice(0, 240)}` }) };
}

/** A file on the machine matches the pattern (or a test of its text) once the run is over. */
export function fileMatches(path: string, test: RegExp | ((text: string) => boolean), label?: string): Check {
	return {
		name: label ?? `${path} ${test instanceof RegExp ? `matches ${test}` : "is as expected"}`,
		run: ({ file }) => {
			const text = file(path);
			if (text === undefined) return { pass: false, note: `${path} does not exist` };
			return (test instanceof RegExp ? test.test(text) : test(text)) ? { pass: true } : { pass: false, note: `${path}: ${text.slice(0, 240)}` };
		},
	};
}

/** A file is exactly as it was set up: the agent left it alone. */
export function fileUnchanged(path: string, original: string): Check {
	return fileMatches(path, (text) => text === original, `${path} unchanged`);
}

/** A check of your own. */
export function check(name: string, run: Check["run"]): Check {
	return { name, run };
}
