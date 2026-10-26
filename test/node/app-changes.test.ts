import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { changesQuery, patchQuery } from "../../public/app/store/changes.ts";
import { queryClient } from "../../public/app/store/queries.ts";

function answering(...answers: [number, object][]) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => {
			const [status, body] = answers.shift()!;
			return new Response(JSON.stringify(body), { status });
		}),
	);
}

beforeEach(() => queryClient.clear());
afterEach(() => vi.unstubAllGlobals());

it("reads a session's changes, and takes another shape of answer as an error, not as changes", async () => {
	answering([200, { branch: "pi/x", base: "main", scope: "branch", source: "mac", files: [{ code: "M", path: "a.ts", added: 1, removed: 0 }], more: false }]);
	expect((await queryClient.fetchQuery(changesQuery(7, "branch"))).files).toHaveLength(1);

	queryClient.clear();
	// The agent on the version before `session` (just after a deploy): its /git answers with the repos.
	answering([200, { machine: "mac", repos: [], github: [] }]);
	await expect(queryClient.fetchQuery(changesQuery(7, "branch"))).rejects.toThrow("answered something else");

	queryClient.clear();
	answering([503, { error: "Uncommitted changes are on the machine the session works on, and neither is on now." }]);
	await expect(queryClient.fetchQuery(changesQuery(7, "uncommitted"))).rejects.toThrow("neither is on now");
});

it("reads one file's diff, and refuses an answer without one", async () => {
	const file = { code: "M", path: "a.ts", added: 1, removed: 0 };
	answering([200, { diff: "diff --git a/a.ts b/a.ts\n", cut: false }]);
	expect((await queryClient.fetchQuery(patchQuery(7, "branch", file))).diff).toContain("a.ts");
	queryClient.clear();
	answering([200, { machine: "mac", repos: [] }]);
	await expect(queryClient.fetchQuery(patchQuery(7, "branch", file))).rejects.toThrow("answered something else");
});
