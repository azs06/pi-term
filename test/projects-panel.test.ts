import { expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { projectRows } from "../public/app/state.js";

const repo = (path: string, github?: string) => ({ path, github, branch: "main", changes: [], prs: [] });
const added = (id: string, kind: "github" | "folder", extra: Record<string, unknown> = {}) => ({ id, kind, name: id, open: false, ...extra });
const keys = (rows: { key: string }[]) => rows.map((r) => r.key);

it("folds a clone of an added repo into its row, matching owner/name in any case", () => {
	const clone = repo("/Users/me/code/pi-term", "azs06/pi-term");
	const rows = projectRows([added("p1", "github", { repo: "AZS06/Pi-Term" })], [clone], []);
	expect(rows).toEqual([{ key: "project:p1", project: expect.objectContaining({ id: "p1" }), repo: clone }]);
});

it("folds a GitHub-only PR project into the added project", () => {
	const gh = { repo: "azs06/pi-term", prs: [{ number: 1, state: "open" }] };
	const rows = projectRows([added("p1", "github", { repo: "azs06/pi-term" })], [], [gh]);
	expect(rows).toEqual([{ key: "project:p1", project: expect.objectContaining({ id: "p1" }), ghProject: gh }]);
});

it("keeps unmatched derived rows in their order, after the added projects", () => {
	const rows = projectRows(
		[added("p1", "github", { repo: "azs06/pi-term" })],
		[repo("/a/one"), repo("/a/pi-term", "azs06/pi-term"), repo("/a/two", "x/two")],
		[
			{ repo: "x/three", prs: [] },
			{ repo: "x/four", prs: [] },
		],
	);
	expect(keys(rows)).toEqual(["project:p1", "/a/one", "/a/two", "github:x/three", "github:x/four"]);
});

it("puts the open project first, the rest in the server's order", () => {
	const rows = projectRows([added("a", "folder"), added("b", "github", { repo: "o/b" }), added("c", "folder", { open: true })], [], []);
	expect(keys(rows)).toEqual(["project:c", "project:a", "project:b"]);
});

it("never matches a folder to a repo", () => {
	const clone = repo("/a/docs", "o/docs");
	const rows = projectRows([added("f", "folder", { name: "docs", repo: "o/docs" })], [clone], [{ repo: "o/docs", prs: [] }]);
	expect(keys(rows)).toEqual(["project:f", "/a/docs", "github:o/docs"]);
	expect(rows[0].repo).toBeUndefined();
});
