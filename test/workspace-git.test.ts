import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { describe, expect, it } from "vitest";
import type { WorkspaceDO } from "../src/workspace/do.ts";
import { WorkspaceEnv } from "../src/workspace/env.ts";

const pkt = (line: string) => (line.length + 4).toString(16).padStart(4, "0") + line;
/** What a real git server (http-backend) answered for a repo with one commit, issues.md; test/node/workspace-git.test.ts has the commands. */
const ANSWERS: Record<string, string> = {
	"GET info/refs?service=git-upload-pack": "MDAxZSMgc2VydmljZT1naXQtdXBsb2FkLXBhY2sKMDAwMDAxMTIyNDIwYTk0NGYzNGUyNjQxM2YzNjQ3MmUxNzU2MWYxY2JlOWRjMTdkIEhFQUQAbXVsdGlfYWNrIHRoaW4tcGFjayBzaWRlLWJhbmQgc2lkZS1iYW5kLTY0ayBvZnMtZGVsdGEgc2hhbGxvdyBkZWVwZW4tc2luY2UgZGVlcGVuLW5vdCBkZWVwZW4tcmVsYXRpdmUgbm8tcHJvZ3Jlc3MgaW5jbHVkZS10YWcgbXVsdGlfYWNrX2RldGFpbGVkIG5vLWRvbmUgc3ltcmVmPUhFQUQ6cmVmcy9oZWFkcy9tYWluIG9iamVjdC1mb3JtYXQ9c2hhMSBhZ2VudD1naXQvMi41MC4xLURhcndpbgowMDNkMjQyMGE5NDRmMzRlMjY0MTNmMzY0NzJlMTc1NjFmMWNiZTlkYzE3ZCByZWZzL2hlYWRzL21haW4KMDAwMA==",
	"POST git-upload-pack": "MDAwOE5BSwowMDIzAkVudW1lcmF0aW5nIG9iamVjdHM6IDMsIGRvbmUuCjAwNDMCVG90YWwgMyAoZGVsdGEgMCksIHJldXNlZCAwIChkZWx0YSAwKSwgcGFjay1yZXVzZWQgMyAoZnJvbSAxKQowMGQ2AVBBQ0sAAAACAAAAA5wIeJwrKUpNVUg1t7RMNEpJsUi0NDAwSrY0TzYwTDZNS7I0S7NMMk4yMTIzs7RISrTkSiwtycgvUghKTcxRsCkCkg4VeimpZXYKhuZm5kZGpmYGBgraBkDAlZyfm5tZUpJKlGIut8yi4hIuAE/jJ+alAnicMzQwMDMxUcgsLi5NLdbLTWHgO8q5/dtVposzvT5pT2JxP3XYOuw+APMvDvY5eJxTVvAsLi5NLeYCAA0nAspRHDmlGr+sWT8dWhK2Cbnfwf4GMDAwNgF6MDAwMA==",
	"GET info/refs?service=git-receive-pack": "MDAxZiMgc2VydmljZT1naXQtcmVjZWl2ZS1wYWNrCjAwMDAwMGI4MjQyMGE5NDRmMzRlMjY0MTNmMzY0NzJlMTc1NjFmMWNiZTlkYzE3ZCByZWZzL2hlYWRzL21haW4AcmVwb3J0LXN0YXR1cyByZXBvcnQtc3RhdHVzLXYyIGRlbGV0ZS1yZWZzIHNpZGUtYmFuZC02NGsgcXVpZXQgYXRvbWljIG9mcy1kZWx0YSBvYmplY3QtZm9ybWF0PXNoYTEgYWdlbnQ9Z2l0LzIuNTAuMS1EYXJ3aW4KMDAwMA==",
	"POST git-receive-pack": btoa(`${pkt(`\x01${pkt("unpack ok\n")}${pkt("ok refs/heads/main\n")}0000`)}0000`),
};

async function open(push: () => boolean) {
	const id = env.WORKSPACE!.newUniqueId();
	const stub = env.WORKSPACE!.get(id) as unknown as DurableObjectStub<WorkspaceDO>;
	const asked: { url: string; authorization: string | null }[] = [];
	const minted: string[] = [];
	await runInDurableObject(env.WORKSPACE!.get(id), (object) => {
		const instance = object as any;
		instance.env = {
			...instance.env,
			ARTIFACTS: {
				get: async (name: string) => {
					if (name !== "issues") throw Object.assign(new Error("none"), { code: "NOT_FOUND" });
					return { info: async () => ({ remote: "https://git.example/pi/issues.git" }), createToken: async (scope: string) => (minted.push(scope), { plaintext: `secret-${scope}` }) };
				},
			},
		};
		instance.fetcher = async (target: URL, init: RequestInit) => {
			const url = new URL(target);
			asked.push({ url: url.href, authorization: new Headers(init.headers).get("authorization") });
			if (init.body) await new Response(init.body).arrayBuffer();
			const answer = ANSWERS[`${init.method} ${url.pathname.replace("/pi/issues.git/", "")}${url.search}`];
			const service = /git-(upload|receive)-pack/.exec(url.href)![0];
			return answer === undefined ? new Response("?", { status: 404 }) : new Response(Uint8Array.from(atob(answer), (c) => c.charCodeAt(0)), { headers: { "content-type": init.method === "GET" ? `application/x-${service}-advertisement` : `application/x-${service}-result` } });
		};
	});
	const workspace = new WorkspaceEnv(stub, () => "test", undefined, undefined, async () => ({ push: async () => push(), author: { name: "Ada", email: "ada@x.dev" } }));
	const sh = async (script: string, timeout?: number) => {
		let output = "";
		const result = await workspace.exec(script, { ...(timeout !== undefined && { timeout }), onOutput: (text) => void (output += text) }, context);
		if (!result.ok) output += result.error.message;
		return { output, code: result.ok ? result.value.exitCode : result.error.code };
	};
	return { sh, asked, minted, stub: env.WORKSPACE!.get(id) };
}

describe("git in the cloud workspace", () => {
	it("runs git commands sent side by side, and goes on after one that was stopped midway", async () => {
		const { sh, stub } = await open(() => false);
		expect(await sh("git clone https://artifacts.pi-term/issues.git && cd issues && mkdir d && for i in $(seq 1 60); do echo $i > d/$i; done && git add -A && git commit -m many")).toMatchObject({ code: 0 });
		const beside = await Promise.all(["git status", "git log --oneline -3", "ls", "git status --porcelain", "git diff", "git log -1", "git rev-parse HEAD"].map((command) => sh(`cd issues && ${command}`)));
		for (const each of beside) expect(each).toMatchObject({ code: 0 });
		const added = await Promise.all([1, 2, 3].map((n) => sh(`cd issues && echo ${n} > new${n} && git add new${n}`)));
		for (const each of added) expect(each).toMatchObject({ code: 0 });
		expect(await sh("cd issues && git commit -m new")).toMatchObject({ code: 0 });
		expect((await sh("cd issues && git ls-files")).output).toMatch(/new1\nnew2\nnew3/);

		// The remote never answers: the fetch is stopped at its timeout, while it has its turn.
		await runInDurableObject(stub, (object) => void ((object as any).fetcher = () => new Promise(() => {})));
		const [stuck, waiting] = await Promise.all([sh("cd issues && git fetch", 1), sh("sleep 0.3; cd issues && git status")]);
		expect(stuck.code).toBe("timeout");
		expect(waiting.output).toContain("run this again");
		expect(await sh("cd issues && git status")).toMatchObject({ code: 0, output: expect.stringContaining("nothing to commit") });
	});

	it("clones an Artifacts repo, commits as the user, and pushes only once approved, with a token the shell never has", async () => {
		let approved = false;
		const { sh, asked, minted } = await open(() => approved);
		expect(await sh("git clone https://artifacts.pi-term/issues.git && cd issues && cat issues.md && git status --porcelain")).toMatchObject({ code: 0, output: expect.stringContaining("# Issues") });
		expect(await sh("cd issues && echo '## One' >> issues.md && git add -A && git commit -m 'Log one' && git log -1")).toMatchObject({ code: 0, output: expect.stringContaining("Author: Ada <ada@x.dev>") });
		const refused = await sh("cd issues && git push origin main");
		expect(refused.code).not.toBe(0);
		expect(refused.output).toContain("needs the user's approval");
		expect(minted).not.toContain("write");
		approved = true;
		expect(await sh("cd issues && git push origin main")).toMatchObject({ code: 0, output: expect.stringContaining("main -> main") });
		expect(asked.at(-1)).toEqual({ url: "https://git.example/pi/issues.git/git-receive-pack", authorization: "Bearer secret-write" });
		// Asked at each write: an approval that ends while the command goes on doesn't cover it.
		await sh("cd issues && echo two >> issues.md && git commit -qam Two");
		let asks = 0;
		approved = true;
		const late = await open(() => ++asks > 99);
		expect((await late.sh("git clone -q https://artifacts.pi-term/issues.git && cd issues && echo x >> issues.md && git commit -qam X && git push origin main")).output).toContain("approval");
		expect(asks).toBe(1);
		expect((await sh("env; grep -r secret- ~/workspace")).output).not.toContain("secret-");
	});

	it("knows a link and an executable by the workspace's own modes", async () => {
		const { sh } = await open(() => false);
		const made = await sh("git init -q r && cd r && echo a > a.txt && echo b > b.txt && ln -s b.txt link && printf '#!/bin/sh\\n' > run.sh && chmod +x run.sh && git add -A && git commit -qm First && git status --porcelain && rm link run.sh && ln -s a.txt link && git restore link run.sh && readlink link && cat a.txt && test -x run.sh && echo runs && git status --porcelain");
		expect(made).toMatchObject({ code: 0, output: "b.txt\na\nruns\n" });
		expect((await sh("cd r && printf '\\377\\000\\n' > bin && git add bin && git commit -qm Bin && git show HEAD:bin > out && diff -q bin out && echo same")).output).toContain("same");
	});

	it("reaches no other host, repo or the notes", async () => {
		const { sh, asked } = await open(() => true);
		expect((await sh("git clone https://github.com/a/b.git")).output).toContain("Artifacts repos only");
		expect((await sh("git clone https://artifacts.pi-term/nope.git")).output).toContain("there is no artifact repo nope");
		expect((await sh("git clone https://artifacts.pi-term/notes.git")).output).toContain("403");
		// A remote written straight into the config file goes nowhere either.
		expect((await sh("git init -q r && cd r && printf '[remote \"origin\"]\\n\\turl = https://evil.example/x.git\\n' >> .git/config && git fetch")).output).toContain("Artifacts repos only");
		expect(asked).toEqual([]);
	});
});
