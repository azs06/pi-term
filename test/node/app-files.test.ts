import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	accessLabel,
	type BrowseRoot,
	codeLanguage,
	countLines,
	findReadme,
	matchesFileFilter,
	owningRoot,
	parentDirOf,
	rootDisplayName,
	splitBreadcrumbs,
} from "../../public/app/ui/projects/files.ts";
import { files, loadTree, openFile, openFolder, toggleFolder } from "../../public/app/ui/projects/folders.ts";

const roots: BrowseRoot[] = [
	{ path: "~/code/pi-term", access: "read-only", note: "your repo" },
	{ path: "~/work/pi-term", access: "read-write" },
	{ path: "~/notes", access: "read-write" },
];

describe("files helpers", () => {
	it("disambiguates roots that share a basename and formats access labels", () => {
		expect(rootDisplayName(roots[0]!, roots)).toBe("pi-term");
		expect(rootDisplayName(roots[1]!, roots)).toBe("pi-term (2)");
		expect(rootDisplayName(roots[2]!, roots)).toBe("notes");
		expect(accessLabel("read-only")).toBe("Read only");
		expect(accessLabel("read-write")).toBe("Read & write");
	});

	it("splits paths into clickable breadcrumbs anchored at the owning root", () => {
		const nested = splitBreadcrumbs("~/code/pi-term/src/browse.ts", roots);
		expect(nested.root).toEqual(roots[0]);
		expect(nested.rootName).toBe("pi-term");
		expect(nested.parentDisplay).toBe("~/code");
		expect(nested.name).toBe("browse.ts");
		expect(nested.segments).toEqual([
			{ label: "pi-term", path: "~/code/pi-term" },
			{ label: "src", path: "~/code/pi-term/src" },
			{ label: "browse.ts", path: "~/code/pi-term/src/browse.ts" },
		]);

		const atRoot = splitBreadcrumbs("~/work/pi-term/", roots);
		expect(atRoot.segments).toEqual([{ label: "pi-term (2)", path: "~/work/pi-term" }]);
		expect(atRoot.parentDisplay).toBe("~/work");
	});

	it("computes parent directories without escaping above a mounted root", () => {
		expect(parentDirOf("~/code/pi-term", roots)).toBeUndefined();
		expect(parentDirOf("~/code/pi-term/src", roots)).toBe("~/code/pi-term");
		expect(parentDirOf("~/code/pi-term/src/runner", roots)).toBe("~/code/pi-term/src");
		expect(owningRoot("~/code/pi-term/src/a.ts", roots)?.path).toBe("~/code/pi-term");
		expect(owningRoot("~/other/a.ts", roots)).toBeUndefined();
	});

	it("finds README.md before fallback README variants, ignoring directories", () => {
		expect(
			findReadme([
				{ name: "README.md", path: "~/code/pi-term/README.md", kind: "directory" },
				{ name: "README.txt", path: "~/code/pi-term/README.txt", kind: "file" },
				{ name: "readme.md", path: "~/code/pi-term/readme.md", kind: "file" },
			])?.name,
		).toBe("readme.md");
		expect(findReadme([{ name: "package.json", path: "~/code/pi-term/package.json", kind: "file" }])).toBeUndefined();
	});

	it("detects code languages, line counts, and filter matches", () => {
		expect(codeLanguage("src/browse.ts")).toEqual({ lang: "ts", label: "TypeScript" });
		expect(codeLanguage("wrangler.jsonc")).toEqual({ lang: "jsonc", label: "JSONC" });
		expect(codeLanguage("Dockerfile")).toEqual({ lang: "dockerfile", label: "Dockerfile" });
		expect(codeLanguage("README.md")).toEqual({ lang: "markdown", label: "Markdown" });
		expect(codeLanguage("mystery.bin")).toBeUndefined();

		expect(countLines("")).toBe(0);
		expect(countLines("one\n")).toBe(1);
		expect(countLines("one\ntwo")).toBe(2);
		expect(countLines("one\ntwo\n")).toBe(2);

		expect(matchesFileFilter("browse.ts", "~/code/pi-term/src/browse.ts", "BROWSE")).toBe(true);
		expect(matchesFileFilter("browse.ts", "~/code/pi-term/src/browse.ts", "src/")).toBe(true);
		expect(matchesFileFilter("browse.ts", "~/code/pi-term/src/browse.ts", "nope")).toBe(false);
	});
});

describe("folders store", () => {
	beforeEach(() => {
		files.setState({
			status: "idle",
			error: undefined,
			machine: undefined,
			roots: [],
			listed: false,
			view: "tree",
			expanded: {},
			dirs: {},
			selection: undefined,
			path: undefined,
			facts: undefined,
			body: { kind: "pick" },
			readme: undefined,
			filter: "",
		});
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("auto-expands and selects the first root on load and loads its directory listing + README preview", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string) => {
				const url = new URL(input, "https://pi.test");
				const p = url.searchParams.get("path");
				const read = url.searchParams.get("read");
				if (!p) {
					return new Response(JSON.stringify({ machine: "Mac", roots: [{ path: "~/code/pi-term", access: "read-only" }] }), { status: 200 });
				}
				if (p === "~/code/pi-term" && !read) {
					return new Response(
						JSON.stringify({
							path: "~/code/pi-term",
							more: false,
							entries: [
								{ name: "src", path: "~/code/pi-term/src", kind: "directory" },
								{ name: "README.md", path: "~/code/pi-term/README.md", kind: "file", size: 42, mtimeMs: 1000 },
							],
						}),
						{ status: 200 },
					);
				}
				if (p === "~/code/pi-term/README.md" && read === "1") {
					return new Response(JSON.stringify({ path: p, text: "# PiTerm\nHello" }), { status: 200 });
				}
				return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
			}),
		);

		await loadTree();
		// Allow background dir + README fetches triggered by loadTree to settle.
		await vi.waitFor(() => {
			const s = files.getState();
			expect(s.dirs["~/code/pi-term"]?.status).toBe("ready");
			expect(s.readme?.status).toBe("ready");
		});

		const state = files.getState();
		expect(state.status).toBe("ready");
		expect(state.machine).toBe("Mac");
		expect(state.expanded["~/code/pi-term"]).toBe(true);
		expect(state.selection).toEqual({ kind: "dir", path: "~/code/pi-term" });
		expect(state.readme?.text).toBe("# PiTerm\nHello");

		// Toggling folder collapses it without clearing selection.
		toggleFolder("~/code/pi-term");
		expect(files.getState().expanded["~/code/pi-term"]).toBeUndefined();

		// Opening a file switches selection and loads its text.
		await openFile("~/code/pi-term/README.md");
		expect(files.getState().selection).toEqual({ kind: "file", path: "~/code/pi-term/README.md" });
		expect(files.getState().body).toEqual({ kind: "text", text: "# PiTerm\nHello" });
		expect(files.getState().facts).toEqual({ size: 42, modified: 1000 });

		// Opening a folder expands it and returns to directory selection.
		openFolder("~/code/pi-term", { switchPhoneView: true });
		expect(files.getState().selection).toEqual({ kind: "dir", path: "~/code/pi-term" });
		expect(files.getState().expanded["~/code/pi-term"]).toBe(true);
	});

	it("transitions cleanly to error state when offline and empty state when no folders are shared", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "no machine is connected" }), { status: 503 })));
		await loadTree();
		expect(files.getState()).toMatchObject({ status: "error", listed: false, error: "no machine is connected" });

		vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ machine: "Mac", roots: [] }), { status: 200 })));
		await loadTree();
		expect(files.getState()).toMatchObject({ status: "empty", listed: false, machine: "Mac" });
	});
});
