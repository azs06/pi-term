import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	accessLabel,
	type BrowseRoot,
	codeLanguage,
	countLines,
	findReadme,
	hasLoadedDescendantMatch,
	matchesFileFilter,
	mediaKind,
	owningRoot,
	parentDirOf,
	parentPathDisplay,
	relativeToRoot,
	rootDisplayName,
	rootKey,
	splitBreadcrumbs,
	subtreeMatches,
} from "../../public/app/ui/projects/files.ts";
import { backToFolders, files, loadDir, loadTree, openFile, openFolder, toggleFolder, treeList } from "../../public/app/ui/projects/folders.ts";

const roots: BrowseRoot[] = [
	{ path: "~/code/pi-term", resolvedPath: "/Users/me/code/pi-term", access: "read-only", note: "your repo" },
	{ path: "~/work/pi-term", resolvedPath: "/Users/me/work/pi-term", access: "read-write" },
	{ path: "/", access: "read-only" },
];

describe("files helpers", () => {
	it("disambiguates roots that share a basename, handles /, and formats access labels", () => {
		expect(rootDisplayName(roots[0]!, roots)).toBe("pi-term");
		expect(rootDisplayName(roots[1]!, roots)).toBe("pi-term (2)");
		expect(rootDisplayName(roots[2]!, roots)).toBe("/");
		expect(rootKey(roots[0]!)).toBe("/Users/me/code/pi-term");
		expect(rootKey(roots[2]!)).toBe("/");
		expect(parentPathDisplay("~/code/pi-term")).toBe("~/code");
		expect(parentPathDisplay("/etc")).toBe("/");
		expect(parentPathDisplay("/")).toBe("");
		expect(accessLabel("read-only")).toBe("Read only");
		expect(accessLabel("read-write")).toBe("Read & write");
	});

	it("matches absolute entry paths under ~/… roots for owningRoot, breadcrumbs, and parentDirOf", () => {
		const nested = splitBreadcrumbs("/Users/me/code/pi-term/src/browse.ts", roots);
		expect(nested.root).toEqual(roots[0]);
		expect(nested.rootName).toBe("pi-term");
		expect(nested.parentDisplay).toBe("~/code");
		expect(nested.name).toBe("browse.ts");
		expect(nested.segments).toEqual([
			{ label: "pi-term", path: "/Users/me/code/pi-term" },
			{ label: "src", path: "/Users/me/code/pi-term/src" },
			{ label: "browse.ts", path: "/Users/me/code/pi-term/src/browse.ts" },
		]);

		expect(owningRoot("/Users/me/code/pi-term/src/a.ts", roots)).toEqual(roots[0]);
		expect(owningRoot("/etc/hosts", roots)).toEqual(roots[2]);
		expect(parentDirOf("/Users/me/code/pi-term", roots)).toBeUndefined();
		expect(parentDirOf("/Users/me/code/pi-term/src", roots)).toBe("/Users/me/code/pi-term");
		expect(parentDirOf("/Users/me/code/pi-term/src/runner", roots)).toBe("/Users/me/code/pi-term/src");
		expect(parentDirOf("/etc", roots)).toBe("/");
		expect(parentDirOf("/", roots)).toBeUndefined();
	});

	it("finds Markdown README entries only, preferring README.md and ignoring directories or .txt", () => {
		expect(
			findReadme([
				{ name: "README.md", path: "/Users/me/code/pi-term/README.md", kind: "directory" },
				{ name: "README.txt", path: "/Users/me/code/pi-term/README.txt", kind: "file" },
				{ name: "readme.markdown", path: "/Users/me/code/pi-term/readme.markdown", kind: "file" },
			])?.name,
		).toBe("readme.markdown");
		expect(findReadme([{ name: "README.txt", path: "/Users/me/code/pi-term/README.txt", kind: "file" }])).toBeUndefined();
	});

	it("detects code languages, media kinds, line counts, and root-relative filtering", () => {
		expect(codeLanguage("src/browse.ts")).toEqual({ lang: "ts", label: "TypeScript" });
		expect(codeLanguage("wrangler.jsonc")).toEqual({ lang: "jsonc", label: "JSONC" });
		expect(codeLanguage("Dockerfile")).toEqual({ lang: "dockerfile", label: "Dockerfile" });
		expect(codeLanguage("mystery.bin")).toBeUndefined();

		expect(mediaKind("diagram.png")).toBe("image");
		expect(mediaKind("clip.mp4")).toBe("video");
		expect(mediaKind("clip.ogv")).toBe("video");
		expect(mediaKind("voice.oga")).toBe("audio");
		expect(mediaKind("notes.md")).toBeUndefined();

		expect(countLines("")).toBe(0);
		expect(countLines("one\n")).toBe(1);
		expect(countLines("one\ntwo")).toBe(2);
		expect(countLines("one\ntwo\n")).toBe(2);

		// Relative path filtering never matches machine ancestor segments like "Users" or "code".
		const rel = relativeToRoot("/Users/me/code/pi-term/src/browse.ts", roots[0]!);
		expect(rel).toBe("src/browse.ts");
		expect(matchesFileFilter("browse.ts", rel, "Users")).toBe(false);
		expect(matchesFileFilter("browse.ts", rel, "src/browse")).toBe(true);

		const dirs = {
			"/Users/me/code/pi-term": {
				entries: [
					{ name: "src", path: "/Users/me/code/pi-term/src", kind: "directory" },
					{ name: "unloaded", path: "/Users/me/code/pi-term/unloaded", kind: "directory" },
				],
			},
			"/Users/me/code/pi-term/src": {
				entries: [{ name: "browse.ts", path: "/Users/me/code/pi-term/src/browse.ts", kind: "file" }],
			},
		};
		expect(hasLoadedDescendantMatch("/Users/me/code/pi-term", roots[0]!, dirs, "browse")).toBe(true);
		expect(hasLoadedDescendantMatch("/Users/me/code/pi-term/unloaded", roots[0]!, dirs, "unloaded")).toBe(false);
		expect(subtreeMatches("/Users/me/code/pi-term/unloaded", "unloaded", roots[0]!, dirs, "unloaded")).toBe(true);
		expect(subtreeMatches("/Users/me/code/pi-term", "pi-term", roots[0]!, dirs, "missing")).toBe(false);
	});
});

function resetStore() {
	files.setState({
		status: "idle",
		error: undefined,
		refreshError: undefined,
		machine: undefined,
		initializedForMachine: undefined,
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
	treeList.current = null;
}

describe("folders store", () => {
	beforeEach(resetStore);
	afterEach(() => {
		vi.unstubAllGlobals();
		treeList.current = null;
	});

	it("preserves nested selection, refreshes README in place, and respects manual collapse across Refresh", async () => {
		let readmeText = "# v1";
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string) => {
				const url = new URL(input, "https://pi.test");
				const p = url.searchParams.get("path");
				const read = url.searchParams.get("read");
				if (!p) {
					return new Response(
						JSON.stringify({
							machine: "Mac",
							roots: [{ path: "~/code/pi-term", resolvedPath: "/Users/me/code/pi-term", access: "read-only" }],
						}),
						{ status: 200 },
					);
				}
				if (p === "/Users/me/code/pi-term" && !read) {
					return new Response(
						JSON.stringify({
							path: "/Users/me/code/pi-term",
							more: false,
							entries: [
								{ name: "src", path: "/Users/me/code/pi-term/src", kind: "directory" },
								{ name: "README.md", path: "/Users/me/code/pi-term/README.md", kind: "file", size: 42, mtimeMs: 1000 },
							],
						}),
						{ status: 200 },
					);
				}
				if (p === "/Users/me/code/pi-term/src" && !read) {
					return new Response(
						JSON.stringify({
							path: "/Users/me/code/pi-term/src",
							more: false,
							entries: [{ name: "browse.ts", path: "/Users/me/code/pi-term/src/browse.ts", kind: "file", size: 120, mtimeMs: 2000 }],
						}),
						{ status: 200 },
					);
				}
				if (p === "/Users/me/code/pi-term/README.md" && read === "1") {
					return new Response(JSON.stringify({ path: p, text: readmeText }), { status: 200 });
				}
				if (p === "/Users/me/code/pi-term/src/browse.ts" && read === "1") {
					return new Response(JSON.stringify({ path: p, text: "export const ok = true;" }), { status: 200 });
				}
				return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
			}),
		);

		await loadTree();
		await vi.waitFor(() => {
			expect(files.getState().dirs["/Users/me/code/pi-term"]?.status).toBe("ready");
			expect(files.getState().readme?.text).toBe("# v1");
		});

		// Refresh reloads an edited README in place.
		readmeText = "# v2 updated";
		await loadTree();
		await vi.waitFor(() => {
			expect(files.getState().readme?.text).toBe("# v2 updated");
		});

		// Collapsing all roots stays collapsed on Refresh.
		toggleFolder("/Users/me/code/pi-term");
		expect(files.getState().expanded["/Users/me/code/pi-term"]).toBeUndefined();
		await loadTree();
		expect(files.getState().expanded["/Users/me/code/pi-term"]).toBeUndefined();

		// Opening a nested file under an absolute path survives Refresh.
		openFolder("/Users/me/code/pi-term/src");
		await vi.waitFor(() => expect(files.getState().dirs["/Users/me/code/pi-term/src"]?.status).toBe("ready"));
		await openFile("/Users/me/code/pi-term/src/browse.ts");
		expect(files.getState().selection).toEqual({ kind: "file", path: "/Users/me/code/pi-term/src/browse.ts" });
		await loadTree();
		expect(files.getState().selection).toEqual({ kind: "file", path: "/Users/me/code/pi-term/src/browse.ts" });
	});

	it("clears cached listings and open file when switching machines even with identical root paths", async () => {
		let machine = "Mac";
		let fileContent = "from mac";
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string) => {
				const url = new URL(input, "https://pi.test");
				const p = url.searchParams.get("path");
				const read = url.searchParams.get("read");
				if (!p) {
					return new Response(JSON.stringify({ machine, roots: [{ path: "/workspace", access: "read-write" }] }), { status: 200 });
				}
				if (p === "/workspace" && !read) {
					return new Response(
						JSON.stringify({
							path: "/workspace",
							more: false,
							entries: [{ name: "note.md", path: "/workspace/note.md", kind: "file", size: 8, mtimeMs: 1 }],
						}),
						{ status: 200 },
					);
				}
				if (p === "/workspace/note.md" && read === "1") {
					return new Response(JSON.stringify({ path: p, text: fileContent }), { status: 200 });
				}
				return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
			}),
		);

		await loadTree();
		await vi.waitFor(() => expect(files.getState().dirs["/workspace"]?.status).toBe("ready"));
		await openFile("/workspace/note.md");
		expect(files.getState().body).toEqual({ kind: "text", text: "from mac" });

		// Switch to another machine exposing the exact same "/workspace" path.
		machine = "Cloud";
		fileContent = "from cloud";
		await loadTree();
		expect(files.getState().machine).toBe("Cloud");
		expect(files.getState().selection).toEqual({ kind: "dir", path: "/workspace" });
		expect(files.getState().body).toEqual({ kind: "pick" });
	});

	it("keeps an already-open file readable on a transient refresh error and shows offline card otherwise", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string) => {
				const url = new URL(input, "https://pi.test");
				const p = url.searchParams.get("path");
				const read = url.searchParams.get("read");
				if (!p) return new Response(JSON.stringify({ machine: "Mac", roots: [{ path: "/repo", access: "read-only" }] }), { status: 200 });
				if (p === "/repo" && !read) return new Response(JSON.stringify({ path: "/repo", more: false, entries: [{ name: "a.ts", path: "/repo/a.ts", kind: "file" }] }), { status: 200 });
				if (p === "/repo/a.ts" && read === "1") return new Response(JSON.stringify({ path: p, text: "hello" }), { status: 200 });
				return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
			}),
		);

		await loadTree();
		await openFile("/repo/a.ts");
		expect(files.getState().body).toEqual({ kind: "text", text: "hello" });

		// Transient 503 during Refresh must not wipe the open file.
		vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "no machine is connected" }), { status: 503 })));
		await loadTree();
		expect(files.getState().listed).toBe(true);
		expect(files.getState().body).toEqual({ kind: "text", text: "hello" });
		expect(files.getState().refreshError).toBe("no machine is connected");

		// Fresh load with nothing open transitions to error state, and empty roots transitions to empty state.
		resetStore();
		await loadTree();
		expect(files.getState()).toMatchObject({ status: "error", listed: false, error: "no machine is connected" });

		vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ machine: "Mac", roots: [] }), { status: 200 })));
		await loadTree();
		expect(files.getState()).toMatchObject({ status: "empty", listed: false, machine: "Mac" });
	});

	it("deduplicates selected-subfolder refresh fetches, drops stale file reads on folder switch, and surfaces loadDir errors", async () => {
		let subFetches = 0;
		let resolveSlowFile!: (res: Response) => void;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string) => {
				const url = new URL(input, "https://pi.test");
				const p = url.searchParams.get("path");
				const read = url.searchParams.get("read");
				if (!p) return new Response(JSON.stringify({ machine: "Mac", roots: [{ path: "/repo", access: "read-only" }] }), { status: 200 });
				if (p === "/repo" && !read) {
					return new Response(JSON.stringify({ path: "/repo", more: false, entries: [{ name: "sub", path: "/repo/sub", kind: "directory" }] }), { status: 200 });
				}
				if (p === "/repo/sub" && !read) {
					subFetches += 1;
					return new Response(JSON.stringify({ path: "/repo/sub", more: false, entries: [{ name: "slow.ts", path: "/repo/sub/slow.ts", kind: "file" }] }), { status: 200 });
				}
				if (p === "/repo/bad" && !read) {
					return new Response(JSON.stringify({ error: "permission denied" }), { status: 403 });
				}
				if (p === "/repo/sub/slow.ts" && read === "1") {
					return new Promise<Response>((resolve) => {
						resolveSlowFile = resolve;
					});
				}
				return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
			}),
		);

		await loadTree();
		openFolder("/repo/sub");
		await vi.waitFor(() => expect(files.getState().dirs["/repo/sub"]?.status).toBe("ready"));
		subFetches = 0;

		// Refresh while /repo/sub is both expanded under /repo and selected: should only fetch /repo/sub once.
		await loadTree();
		await vi.waitFor(() => expect(files.getState().dirs["/repo/sub"]?.status).toBe("ready"));
		expect(subFetches).toBe(1);

		// Switching back to a folder invalidates an in-flight file read.
		const pending = openFile("/repo/sub/slow.ts");
		openFolder("/repo/sub");
		resolveSlowFile(new Response(JSON.stringify({ path: "/repo/sub/slow.ts", text: "late" }), { status: 200 }));
		await pending;
		expect(files.getState().selection).toEqual({ kind: "dir", path: "/repo/sub" });
		expect(files.getState().body).toEqual({ kind: "pick" });

		// loadDir records errors cleanly.
		await loadDir("/repo/bad");
		expect(files.getState().dirs["/repo/bad"]).toMatchObject({ status: "error", error: "permission denied" });
	});

	it("focuses the active aria-current item first on backToFolders instead of the first chevron", () => {
		const focusFirst = vi.fn();
		const focusActive = vi.fn();
		treeList.current = {
			querySelector: (selector: string) => {
				if (selector === '[aria-current="true"]') return { focus: focusActive };
				if (selector === "button") return { focus: focusFirst };
				return null;
			},
		} as unknown as HTMLElement;

		backToFolders();
		expect(files.getState().view).toBe("tree");
		expect(focusActive).toHaveBeenCalledTimes(1);
		expect(focusFirst).not.toHaveBeenCalled();
	});
});
