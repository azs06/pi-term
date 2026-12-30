import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { build } from "esbuild";
import { claudeCodeCommand, piScript, RunReader } from "../../src/claude-code/extension.ts";

let dir: string;
let script: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-term-claude-test-"));
	script = join(dir, "pi.mjs");
	writeFileSync(script, piScript());
	return () => rmSync(dir, { recursive: true, force: true });
});

/** Runs the hook on one tool call: its exit code and what it told Claude Code. */
function hook(tool_name: string, tool_input: Record<string, unknown>) {
	const ran = spawnSync("node", [script, "hook"], { input: JSON.stringify({ tool_name, tool_input }), encoding: "utf8" });
	return { code: ran.status, said: ran.stderr };
}

describe("the PreToolUse hook", () => {
	it("refuses what pi-term's approvals would ask about, and lets local work through", () => {
		for (const command of [
			"git push origin main",
			"git -C repo push",
			"cd x && git commit -m y && git push",
			'git -C "my repo" push',
			"wrangler deploy",
			"npm publish",
			"gh pr create --fill",
			"curl -X POST https://example.com",
			"ssh host ls",
			"git remote set-url origin git@github.com:a/b",
			// The shell takes quotes and backslashes out of words.
			"g'it' push",
			"git pu''sh origin main",
			"cd x && g''it push origin main",
			'bash -c "g\'it\' push"',
			"gi\\t push",
			"/usr/bin/g''it push",
		]) {
			expect(hook("Bash", { command }).code, command).toBe(2);
		}
		expect(hook("Bash", { command: "git push" }).said).toContain("Refused by the user's PiTerm policy (Push code)");
		for (const command of ["npm test", "git status && git diff", "git commit -am fix", "curl https://example.com", "ls ~/.ssh"]) {
			expect(hook("Bash", { command }).code, command).toBe(0);
		}
	});

	it("refuses git's push settings and hooks through the file tools, connectors, and anything unreadable", () => {
		expect(hook("Write", { file_path: "/r/.git/config" }).code).toBe(2);
		expect(hook("Edit", { file_path: "/r/.git/hooks/pre-push" }).code).toBe(2);
		expect(hook("Edit", { file_path: "/r/src/git/config.ts" }).code).toBe(0);
		expect(hook("mcp__gmail__send", {}).code).toBe(2);
		expect(spawnSync("node", [script, "hook"], { input: "{not json", encoding: "utf8" }).status).toBe(2);
	});
});

describe("the PreToolUse hook in the user's own clone", () => {
	const own = { branches: ["pi/fix", "main"], theirs: ["notes.md"] };
	const refusedThere = ["git clean -fd", "git reset --hard", "cd x && git checkout -- a.ts", "git checkout .", "g'it' stash dr\"op\"", "bash -c 'git branch -D old'", "git ls-files | xargs git restore", "git checkout old"];
	const check = () => {
		for (const command of refusedThere) expect(hook("Bash", { command }).code, command).toBe(2);
		expect(hook("Bash", { command: "git clean -fd" }).said).toContain("so the user can be asked, or the work done in a copy");
		expect(hook("Bash", { command: "git push" }).code).toBe(2);
		for (const command of ["git add -A", "git commit -am x"]) expect(hook("Bash", { command }).said, command).toContain("Add your own files by name");
		for (const command of ["git status", "git add a.ts && git commit -m x", "git checkout pi/fix", "git stash", "npm test"]) expect(hook("Bash", { command }).code, command).toBe(0);
	};

	it("refuses git that throws work away, there only", () => {
		for (const command of refusedThere) expect(hook("Bash", { command }).code, command).toBe(0);
		writeFileSync(script, piScript(own));
		check();
	});

	it("does so as the Worker's bundler leaves the function, too", async () => {
		for (const minify of [false, true]) {
			const out = join(dir, `bundle-${minify}.mjs`);
			await build({ stdin: { contents: `import { piScript } from "./src/claude-code/extension.ts"; console.log(piScript(${JSON.stringify(own)}));`, resolveDir: process.cwd() }, bundle: true, keepNames: true, minify, format: "esm", platform: "node", target: "es2024", outfile: out, logLevel: "silent" });
			writeFileSync(script, execFileSync("node", [out], { encoding: "utf8" }));
			expect(spawnSync("node", [script, "hook"], { input: "{}", encoding: "utf8" }).stderr, `minify ${minify}`).toBe("");
			check();
		}
	});

	it("is told whose the folder is", () => {
		const run = { dir: "/tmp/x", folder: "/r", task: "t", mode: "edit" as const, maxTurns: 1 };
		expect(claudeCodeCommand({ ...run, own })).toContain("the user changed these files".replace("the", "The"));
		expect(claudeCodeCommand(run)).not.toContain("own clone");
	});
});

describe("the auth check", () => {
	const auth = (status: object) => spawnSync("node", [script, "auth"], { input: JSON.stringify(status), encoding: "utf8" });
	it("accepts only a claude.ai login", () => {
		expect(auth({ loggedIn: true, authMethod: "claude.ai" }).status).toBe(0);
		const key = auth({ loggedIn: true, authMethod: "api_key" });
		expect(key.status).toBe(4);
		expect(key.stdout).toContain("not a Claude subscription");
		expect(auth({ loggedIn: false }).stdout).toContain("not signed in");
	});
});

/** Stream-json as Claude Code prints it, one event per line. */
const events = (...list: object[]) => `${list.map((e) => JSON.stringify(e)).join("\n")}\n`;

describe("the filter", () => {
	it("keeps a character split across reads, and its last line when the reader is slow", () => {
		const text = "é😀".repeat(5_000);
		const stream = events(...Array.from({ length: 300 }, (_, i) => ({ type: "assistant", message: { content: [{ type: "text", text: `step ${i} ${"x".repeat(250)}` }] } })), {
			type: "result",
			subtype: "success",
			result: text,
			session_id: "s",
			num_turns: 1,
		});
		const input = join(dir, "events.jsonl");
		writeFileSync(input, stream);
		// Feeds the filter in 1001-byte pieces, and reads its output only after a second.
		const ran = spawnSync("bash", ["-c", `node -e 'const b=require("fs").readFileSync(process.argv[1]);let i=0;const t=setInterval(()=>{if(i>=b.length){clearInterval(t);return}process.stdout.write(b.subarray(i,i+=1001))},0)' ${input} | node ${script} filter | (sleep 1; cat)`], {
			encoding: "utf8",
			maxBuffer: 10_000_000,
		});
		const result = ran.stdout
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line.slice(5)))
			.find((event) => event.t === "result");
		expect(result?.text).toBe(text.slice(0, 20_000));
	});

	it("condenses the stream into marked events, and stops an API-key run at once", () => {
		const stream = events(
			{ type: "system", subtype: "init", session_id: "s1", model: "claude-opus-5-5", apiKeySource: "none" },
			{ type: "assistant", message: { content: [{ type: "text", text: "Looking." }, { type: "tool_use", name: "Bash", input: { command: "npm test" } }] } },
			{ type: "user", message: { content: [{ type: "tool_result", content: "x".repeat(50_000) }] } },
			{ type: "result", subtype: "success", is_error: false, result: "Fixed it.", session_id: "s1", num_turns: 3, permission_denials: [{ tool_name: "Bash", tool_input: { command: "git push" } }] },
		);
		const ran = spawnSync("node", [script, "filter"], { input: `${stream}warning: something\n`, encoding: "utf8" });
		expect(ran.status).toBe(0);
		const lines = ran.stdout.trim().split("\n");
		expect(lines.every((line) => line.startsWith("@@PI "))).toBe(true);
		expect(ran.stdout.length).toBeLessThan(2_000);
		const parsed = lines.map((line) => JSON.parse(line.slice(5)));
		expect(parsed).toEqual([
			{ t: "init", session: "s1", model: "claude-opus-5-5", apiKeySource: "none" },
			{ t: "say", text: "Looking." },
			{ t: "tool", name: "Bash", on: "npm test" },
			{ t: "result", subtype: "success", isError: false, text: "Fixed it.", session: "s1", turns: 3, denials: ["Bash: git push"] },
			{ t: "raw", text: "warning: something" },
		]);

		const keyed = spawnSync("node", [script, "filter"], { input: events({ type: "system", subtype: "init", apiKeySource: "ANTHROPIC_API_KEY" }, { type: "result", result: "spent" }), encoding: "utf8" });
		expect(keyed.signal).toBe("SIGTERM");
		expect(keyed.stdout).toContain("not the Claude subscription");
		expect(keyed.stdout).not.toContain("spent");
	});
});

describe("the whole command", () => {
	/** A fake `claude` on the PATH: answers `auth status`, then plays a session that also runs the hook it was given. */
	function fakeClaude(authMethod = "claude.ai") {
		const bin = join(dir, "bin");
		mkdirSync(bin);
		const fake = join(bin, "claude");
		writeFileSync(
			fake,
			`#!/usr/bin/env node
const { execSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "auth") { console.log(JSON.stringify({ loggedIn: true, authMethod: ${JSON.stringify(authMethod)} })); process.exit(0); }
fs.writeFileSync(${JSON.stringify(join(dir, "args.json"))}, JSON.stringify({ args, env: { key: process.env.ANTHROPIC_API_KEY ?? null }, task: fs.readFileSync(0, "utf8"), cwd: process.cwd() }));
const settings = JSON.parse(fs.readFileSync(args[args.indexOf("--settings") + 1], "utf8"));
fs.writeFileSync(${JSON.stringify(join(dir, "settings.json"))}, JSON.stringify(settings));
const hook = settings.hooks.PreToolUse[0].hooks[0].command;
const push = spawnSync("sh", ["-c", hook], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "git push" } }) }).status;
const out = (e) => console.log(JSON.stringify(e));
out({ type: "system", subtype: "init", session_id: "sess-9", model: "claude-sonnet-5-5", apiKeySource: "none" });
out({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "a.txt" } }] } });
fs.writeFileSync("a.txt", "changed");
out({ type: "result", subtype: "success", is_error: false, result: "push hook exit " + push, session_id: "sess-9", num_turns: 2, permission_denials: [] });
`,
		);
		chmodSync(fake, 0o755);
		return bin;
	}

	function repo() {
		const path = join(dir, "repo");
		mkdirSync(path);
		execFileSync("git", ["init", "-q"], { cwd: path });
		writeFileSync(join(path, "a.txt"), "original");
		execFileSync("git", ["add", "."], { cwd: path });
		execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: path });
		return path;
	}

	it("writes its files, runs Claude Code with the hook and the task, lists the changes, and cleans up", () => {
		const bin = fakeClaude();
		const folder = repo();
		const work = join(dir, "work");
		const task = "Fix it.\nPI_TERM_ not a delimiter 'quotes' $HOME `ticks`\nEOF";
		const command = claudeCodeCommand({ dir: work, folder, task, mode: "read", maxTurns: 7, resume: "sess-1", model: "opus" });
		const ran = spawnSync("bash", ["-c", command], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ANTHROPIC_API_KEY: "sk-should-not-pass" } });
		expect(ran.status, ran.stderr).toBe(0);

		const seen = JSON.parse(readFileSync(join(dir, "args.json"), "utf8")) as { args: string[]; env: { key: string | null }; task: string; cwd: string };
		expect(seen.task).toBe(`${task}\n`);
		expect(seen.env.key).toBeNull();
		expect(seen.cwd).toBe(execFileSync("realpath", [folder], { encoding: "utf8" }).trim());
		const flags = seen.args.join(" ");
		const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
		expect(settings.disableAllHooks).toBe(false);
		for (const flag of ["-p", "--output-format stream-json", "--strict-mcp-config", "--permission-mode acceptEdits", "--allowedTools Bash", "--disallowedTools Edit,MultiEdit,Write,NotebookEdit", "--max-turns 7", "--resume sess-1", "--model opus"]) {
			expect(flags).toContain(flag);
		}
		expect(flags).not.toContain("--system-prompt ");
		expect(flags).not.toContain("--bare");

		const reader = new RunReader(() => {});
		reader.push(ran.stdout);
		reader.end();
		expect(reader.result).toMatchObject({ text: "push hook exit 2", session: "sess-9", turns: 2 });
		expect(reader.changed).toEqual([" M a.txt"]);
		expect(existsSync(work)).toBe(false);
	});

	it("stops Claude Code at once if it would bill an API key, though it outlives a closed pipe (and under the runner's sandbox, where ps is denied)", () => {
		const bin = join(dir, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "claude"),
			`#!/usr/bin/env node
if (process.argv[2] === "auth") { console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" })); process.exit(0); }
process.stdout.on("error", () => {});
console.log(JSON.stringify({ type: "system", subtype: "init", apiKeySource: "apiKeyHelper" }));
setTimeout(() => {}, 60_000);
`,
		);
		chmodSync(join(bin, "claude"), 0o755);
		const started = Date.now();
		const ran = spawnSync("bash", ["-c", claudeCodeCommand({ dir: join(dir, "work"), folder: repo(), task: "x", mode: "edit", maxTurns: 5 })], {
			encoding: "utf8",
			env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
			timeout: 30_000,
		});
		expect(Date.now() - started).toBeLessThan(15_000);
		expect(ran.stdout).toContain("not the Claude subscription; stopped");
	});

	it("won't start an edit run in a folder it can't write", () => {
		const bin = fakeClaude();
		const folder = repo();
		chmodSync(folder, 0o555);
		try {
			const ran = spawnSync("bash", ["-c", claudeCodeCommand({ dir: join(dir, "work"), folder, task: "x", mode: "edit", maxTurns: 5 })], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
			expect(ran.status).toBe(7);
			expect(ran.stdout).toContain("read-only for the agent");
			expect(existsSync(join(dir, "args.json"))).toBe(false);
		} finally {
			chmodSync(folder, 0o755);
		}
	});

	it("stops Claude Code at once when the filter crashes", () => {
		const bin = join(dir, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "claude"),
			`#!/usr/bin/env node
if (process.argv[2] === "auth") { console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" })); process.exit(0); }
process.stdout.on("error", () => {});
console.log(JSON.stringify({ type: "system", subtype: "init", apiKeySource: "none" }));
console.log(JSON.stringify({ type: "assistant", message: { content: 5 } }));
setTimeout(() => console.log("late"), 20_000);
`,
		);
		chmodSync(join(bin, "claude"), 0o755);
		const started = Date.now();
		const ran = spawnSync("bash", ["-c", claudeCodeCommand({ dir: join(dir, "work"), folder: repo(), task: "x", mode: "read", maxTurns: 5 })], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, timeout: 40_000 });
		expect(Date.now() - started).toBeLessThan(10_000);
		expect(ran.status).not.toBe(0);
	});

	it("stops before Claude Code runs when it isn't signed in with a subscription", () => {
		const bin = fakeClaude("api_key");
		const ran = spawnSync("bash", ["-c", claudeCodeCommand({ dir: join(dir, "work"), folder: repo(), task: "x", mode: "edit", maxTurns: 5 })], {
			encoding: "utf8",
			env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
		});
		expect(ran.status).toBe(4);
		expect(existsSync(join(dir, "args.json"))).toBe(false);
		const reader = new RunReader(() => {});
		reader.push(ran.stdout);
		reader.end();
		expect(reader.failure).toContain("not a Claude subscription");
	});
});
