/**
 * State-level tests for the Files view's Cloud + Machine integration (public/app/ui/projects/folders.ts):
 * - Empty Cloud stays hidden when a machine is paired (today's users see no empty Cloud section).
 * - Empty Cloud appears immediately when no machine is paired (no "No machine connected" wall).
 * - Non-empty Cloud appears beside a connected machine, keeps separate dir caches on colliding paths, and stays usable if the machine goes offline.
 * - Conflict-checked save surfaces WorkspaceConflictError (409) without overwriting.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOUD_ROOT, WorkspaceConflictError } from "../../public/app/ui/projects/workspaceApi.ts";

// Provide minimal browser globals for folders.ts / queries.ts in Node.
const storage = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
	value: {
		getItem: (k: string) => storage.get(k) ?? null,
		setItem: (k: string, v: string) => storage.set(k, v),
		removeItem: (k: string) => storage.delete(k),
	},
	configurable: true,
});

// Mock react-dom flushSync so folders.ts runs cleanly in Node without a DOM.
vi.mock("react-dom", () => ({ flushSync: (fn: () => void) => fn() }));

const { files, loadTree, openFile, openFolder, saveCloudFile, setUnsaved, deleteCloudEntry, restoreCloudBatch, uploadCloudFiles } = await import("../../public/app/ui/projects/folders.ts");
const { confirming, confirmNow, dismissConfirm } = await import("../../public/app/ui/common/confirm.ts");
const { writerLabel } = await import("../../public/app/ui/projects/WorkspaceUndo.tsx");

function resetStore() {
	files.setState({
		status: "idle",
		error: undefined,
		refreshError: undefined,
		cloudAvailable: false,
		cloudVisible: false,
		cloudPinned: false,
		cloudExpanded: {},
		cloudDirs: {},
		initializedCloud: undefined,
		machine: undefined,
		runnerId: undefined,
		initializedForMachine: undefined,
		roots: [],
		listed: false,
		view: "tree",
		expanded: {},
		dirs: {},
		selection: undefined,
		path: undefined,
		facts: undefined,
		fileMeta: undefined,
		body: { kind: "pick" },
		readme: undefined,
		filter: "",
		changedOnly: false,
		fileView: "file",
	});
}

function mockFetch(handler: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
	return vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
		const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		return handler(new URL(raw, "https://pi.test"), init);
	});
}

describe("Files view Cloud + Machine state", () => {
	beforeEach(() => {
		resetStore();
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("hides empty Cloud when a machine is paired, showing only the machine's folders", async () => {
		mockFetch((url) => {
			if (url.pathname === "/workspace/list") return Response.json({ path: CLOUD_ROOT, entries: [], more: false, hasDeleted: false });
			if (url.pathname === "/browse" && !url.searchParams.has("path")) {
				return Response.json({ machine: "Mac", runnerId: "mac", roots: [{ path: "~/workspace", resolvedPath: "/Users/me/workspace", access: "read-write" }] });
			}
			if (url.pathname === "/browse") return Response.json({ path: "/Users/me/workspace", entries: [{ name: "notes.md", path: "/Users/me/workspace/notes.md", kind: "file", size: 5, mtimeMs: 1 }], more: false });
			return new Response("not found", { status: 404 });
		});

		await loadTree({ hasPairedMachine: true });
		const s = files.getState();
		expect(s.status).toBe("ready");
		expect(s.cloudAvailable).toBe(true);
		expect(s.cloudVisible).toBe(false);
		expect(s.machine).toBe("Mac");
		expect(s.selection).toEqual({ kind: "dir", scope: "machine", path: "/Users/me/workspace" });
	});

	it("shows Cloud immediately when no machine is paired and /browse is offline (503)", async () => {
		mockFetch((url) => {
			if (url.pathname === "/workspace/list") return Response.json({ path: CLOUD_ROOT, entries: [], more: false, hasDeleted: false });
			if (url.pathname === "/browse") return Response.json({ error: "no machine is connected" }, { status: 503 });
			return new Response("not found", { status: 404 });
		});

		await loadTree({ hasPairedMachine: false });
		const s = files.getState();
		expect(s.status).toBe("ready");
		expect(s.listed).toBe(true);
		expect(s.cloudVisible).toBe(true);
		expect(s.machine).toBeUndefined();
		expect(s.roots).toEqual([]);
		expect(s.selection).toEqual({ kind: "dir", scope: "cloud", path: CLOUD_ROOT });
	});

	it("shows non-empty Cloud beside a machine with identical /home/pi/workspace path without colliding, and keeps Cloud open if machine goes offline", async () => {
		let machineOnline = true;
		mockFetch((url) => {
			if (url.pathname === "/workspace/list") {
				return Response.json({ path: CLOUD_ROOT, entries: [{ name: "cloud.md", path: `${CLOUD_ROOT}/cloud.md`, kind: "file", size: 10, mtimeMs: 100 }], more: false, hasDeleted: false });
			}
			if (url.pathname === "/workspace/read") return Response.json({ path: `${CLOUD_ROOT}/cloud.md`, text: "from-cloud", size: 10, mtimeMs: 100 });
			if (url.pathname === "/browse") {
				if (!machineOnline) return Response.json({ error: "no machine is connected" }, { status: 503 });
				if (!url.searchParams.has("path")) {
					return Response.json({ machine: "linux-box", runnerId: "linux", roots: [{ path: "~/workspace", resolvedPath: CLOUD_ROOT, access: "read-write" }] });
				}
				return Response.json({ path: CLOUD_ROOT, entries: [{ name: "local.md", path: `${CLOUD_ROOT}/local.md`, kind: "file", size: 9, mtimeMs: 200 }], more: false });
			}
			return new Response("not found", { status: 404 });
		});

		await loadTree({ hasPairedMachine: true });
		await vi.waitFor(() => expect(files.getState().dirs[CLOUD_ROOT]?.status).toBe("ready"));
		expect(files.getState().cloudVisible).toBe(true);
		expect(files.getState().cloudDirs[CLOUD_ROOT]?.entries.map((e) => e.name)).toEqual(["cloud.md"]);
		expect(files.getState().dirs[CLOUD_ROOT]?.entries.map((e) => e.name)).toEqual(["local.md"]);

		await openFile(`${CLOUD_ROOT}/cloud.md`, undefined, { scope: "cloud" });
		expect(files.getState().body).toEqual({ kind: "text", text: "from-cloud" });
		expect(files.getState().fileMeta).toEqual({ mtimeMs: 100, size: 10 });

		// Machine disconnects: Cloud file stays open and Files stays ready.
		machineOnline = false;
		await loadTree({ hasPairedMachine: true });
		expect(files.getState().status).toBe("ready");
		expect(files.getState().cloudVisible).toBe(true);
		expect(files.getState().roots).toEqual([]);
		expect(files.getState().selection).toEqual({ kind: "file", scope: "cloud", path: `${CLOUD_ROOT}/cloud.md` });
		expect(files.getState().body).toEqual({ kind: "text", text: "from-cloud" });
	});

	it("sends expected mtime/size on save, surfaces 409 conflict, and supports delete + undo restoreBatch", async () => {
		let seenHeaders: Headers | undefined;
		let conflictOnce = true;
		mockFetch((url, init) => {
			if (url.pathname === "/workspace/list") return Response.json({ path: CLOUD_ROOT, entries: [{ name: "a.md", path: `${CLOUD_ROOT}/a.md`, kind: "file", size: 3, mtimeMs: 500 }], more: false });
			if (url.pathname === "/workspace/read") return Response.json({ path: `${CLOUD_ROOT}/a.md`, text: "old", size: 3, mtimeMs: 500 });
			if (url.pathname === "/workspace/file" && init?.method === "PUT") {
				seenHeaders = new Headers(init.headers);
				if (conflictOnce && seenHeaders.get("x-expected-mtime") === "500") {
					conflictOnce = false;
					return Response.json({ error: "changed since it was opened", code: "CONFLICT" }, { status: 409 });
				}
				return Response.json({ path: `${CLOUD_ROOT}/a.md`, size: 3, mtimeMs: 900 });
			}
			if (url.pathname === "/workspace/file" && init?.method === "DELETE") {
				return Response.json({ deleted: true, batch: "batch-1" });
			}
			if (url.pathname === "/workspace/restore-batch" && init?.method === "POST") {
				return Response.json({ paths: [`${CLOUD_ROOT}/a.md`] });
			}
			return Response.json({ error: "offline" }, { status: 503 });
		});

		await loadTree({ hasPairedMachine: false });
		await openFile(`${CLOUD_ROOT}/a.md`, undefined, { scope: "cloud" });
		const meta = files.getState().fileMeta!;
		await expect(saveCloudFile(`${CLOUD_ROOT}/a.md`, "new", meta)).rejects.toBeInstanceOf(WorkspaceConflictError);
		expect(seenHeaders?.get("x-expected-mtime")).toBe("500");
		expect(seenHeaders?.get("x-expected-size")).toBe("3");

		// Overwrite without expected succeeds, passes parents=1 (so it recreates even if deleted), and updates fileMeta.
		await saveCloudFile(`${CLOUD_ROOT}/a.md`, "new");
		expect(files.getState().fileMeta).toEqual({ mtimeMs: 900, size: 3 });

		// Delete + restoreBatch.
		const batch = await deleteCloudEntry(`${CLOUD_ROOT}/a.md`);
		expect(batch).toBe("batch-1");
		const restored = await restoreCloudBatch(batch);
		expect(restored).toEqual([`${CLOUD_ROOT}/a.md`]);
	});

	it("maps workspace version authors to agent name, You for user, and nothing when unknown", () => {
		const agents = [
			{ id: "7f9a0000-0000-4000-8000-000000000001", name: "Researcher" },
			{ id: "7f9a0000-0000-4000-8000-000000000002", name: "Writer" },
		];
		expect(writerLabel("user", agents)).toBe("You");
		expect(writerLabel("7f9a0000-0000-4000-8000-000000000001", agents)).toBe("Researcher");
		expect(writerLabel("deleted-agent-uuid", agents)).toBeUndefined();
		expect(writerLabel("chat 12", agents)).toBeUndefined();
	});

	it("recreates a file when overwriting after it was deleted (409 -> Overwrite with parents=1)", async () => {
		let exists = true;
		let lastPutUrl: URL | undefined;
		mockFetch((url, init) => {
			if (url.pathname === "/workspace/list") {
				return Response.json({
					path: CLOUD_ROOT,
					entries: exists ? [{ name: "gone.md", path: `${CLOUD_ROOT}/gone.md`, kind: "file", size: 4, mtimeMs: 700 }] : [],
					more: false,
				});
			}
			if (url.pathname === "/workspace/read") {
				return exists
					? Response.json({ path: `${CLOUD_ROOT}/gone.md`, text: "orig", size: 4, mtimeMs: 700 })
					: Response.json({ error: "not found" }, { status: 404 });
			}
			if (url.pathname === "/workspace/file" && init?.method === "PUT") {
				lastPutUrl = url;
				const headers = new Headers(init.headers);
				if (headers.has("x-expected-mtime") && !exists) {
					return Response.json({ error: "changed since it was opened", code: "CONFLICT" }, { status: 409 });
				}
				exists = true;
				return Response.json({ path: `${CLOUD_ROOT}/gone.md`, size: 9, mtimeMs: 1200 });
			}
			return Response.json({ error: "offline" }, { status: 503 });
		});

		await loadTree({ hasPairedMachine: false });
		await openFile(`${CLOUD_ROOT}/gone.md`, undefined, { scope: "cloud" });
		const meta = files.getState().fileMeta!;
		// File deleted while open:
		exists = false;
		await expect(saveCloudFile(`${CLOUD_ROOT}/gone.md`, "recreated", meta)).rejects.toBeInstanceOf(WorkspaceConflictError);
		// Overwrite without expected recreates the file with parents=1:
		await saveCloudFile(`${CLOUD_ROOT}/gone.md`, "recreated");
		expect(exists).toBe(true);
		expect(lastPutUrl?.searchParams.get("parents")).toBe("1");
		expect(files.getState().body).toEqual({ kind: "text", text: "recreated" });
		expect(files.getState().fileMeta).toEqual({ mtimeMs: 1200, size: 9 });
	});

	it("keeps an open machine file and its folders when the machine goes away, and an open cloud file when the cloud can't be read", async () => {
		let down = "";
		mockFetch((url) => {
			if (url.pathname.startsWith("/workspace/") && down === "cloud") return Response.json({ error: "cloud down" }, { status: 500 });
			if (url.pathname === "/workspace/list") return Response.json({ path: CLOUD_ROOT, entries: [{ name: "c.md", path: `${CLOUD_ROOT}/c.md`, kind: "file", size: 1, mtimeMs: 1 }], more: false });
			if (url.pathname === "/workspace/read") return Response.json({ path: `${CLOUD_ROOT}/c.md`, text: "c", size: 1, mtimeMs: 1 });
			if (down === "mac") return Response.json({ error: "asleep" }, { status: 503 });
			if (url.searchParams.has("read")) return Response.json({ text: "mine" });
			if (url.searchParams.has("path")) return Response.json({ path: "/Users/me/w", entries: [], more: false });
			return Response.json({ machine: "Mac", runnerId: "mac", roots: [{ path: "/Users/me/w", access: "read-write" }] });
		});
		await loadTree({ hasPairedMachine: true });
		await openFile("/Users/me/w/a.md");
		down = "mac";
		await loadTree({ hasPairedMachine: true });
		expect(files.getState()).toMatchObject({ refreshError: "asleep", machineLost: true, machine: "Mac", selection: { kind: "file", scope: "machine", path: "/Users/me/w/a.md" }, body: { kind: "text", text: "mine" } });
		expect(files.getState().roots).toHaveLength(1);

		down = "";
		await loadTree({ hasPairedMachine: true });
		expect(files.getState().refreshError).toBeUndefined();
		await openFile(`${CLOUD_ROOT}/c.md`, undefined, { scope: "cloud" });
		down = "cloud";
		await loadTree({ hasPairedMachine: true });
		expect(files.getState()).toMatchObject({ refreshError: "cloud down", machineLost: false, cloudVisible: true, selection: { kind: "file", scope: "cloud" }, body: { kind: "text", text: "c" } });
	});

	it("keeps the cloud file that is open when the cloud holds nothing else to show", async () => {
		let entries: unknown[] = [{ name: "a.md", path: `${CLOUD_ROOT}/a.md`, kind: "file", size: 1, mtimeMs: 1 }];
		mockFetch((url) => {
			if (url.pathname === "/workspace/list") return Response.json({ path: CLOUD_ROOT, entries, more: false });
			if (url.pathname === "/workspace/read") return Response.json({ path: `${CLOUD_ROOT}/a.md`, text: "a", size: 1, mtimeMs: 1 });
			if (url.searchParams.has("path")) return Response.json({ path: "/Users/me/w", entries: [], more: false });
			return Response.json({ machine: "Mac", runnerId: "mac", roots: [{ path: "/Users/me/w", access: "read-write" }] });
		});
		await loadTree({ hasPairedMachine: true });
		await openFile(`${CLOUD_ROOT}/a.md`, undefined, { scope: "cloud" });
		entries = [];
		await loadTree({ hasPairedMachine: true });
		expect(files.getState()).toMatchObject({ cloudVisible: true, selection: { kind: "file", scope: "cloud", path: `${CLOUD_ROOT}/a.md` } });
	});

	it("asks before showing anything else over unsaved edits", async () => {
		mockFetch((url) => (url.pathname === "/workspace/read" ? Response.json({ path: url.searchParams.get("path"), text: "t", size: 1, mtimeMs: 1 }) : Response.json({ path: CLOUD_ROOT, entries: [], more: false })));
		const at = () => files.getState().selection?.path;
		await openFile(`${CLOUD_ROOT}/a.md`, undefined, { scope: "cloud" });
		setUnsaved({ path: `${CLOUD_ROOT}/a.md`, name: "a.md" });
		await openFile(`${CLOUD_ROOT}/b.md`, undefined, { scope: "cloud" });
		expect(at()).toBe(`${CLOUD_ROOT}/a.md`);
		expect(confirming.getState().ask?.title).toBe("Discard unsaved changes?");
		dismissConfirm();
		openFolder(CLOUD_ROOT, { scope: "cloud" });
		expect(at()).toBe(`${CLOUD_ROOT}/a.md`);
		await confirmNow();
		expect(at()).toBe(CLOUD_ROOT);
		await openFile(`${CLOUD_ROOT}/b.md`, undefined, { scope: "cloud" });
		expect(at()).toBe(`${CLOUD_ROOT}/b.md`);
	});

	it("uploads nothing over a file that is there until told to", async () => {
		const puts: string[] = [];
		mockFetch((url, init) => {
			if (init?.method !== "PUT") return Response.json({ path: CLOUD_ROOT, entries: [], more: false });
			const exclusive = url.searchParams.has("exclusive");
			puts.push(`${url.searchParams.get("path")!.split("/").at(-1)} ${exclusive}`);
			if (exclusive && url.searchParams.get("path")!.endsWith("a.md")) return Response.json({ error: "already exists", code: "EEXIST" }, { status: 409 });
			return Response.json({ path: "x" });
		});
		const picked = [new File(["1"], "a.md"), new File(["2"], "b.md")];
		const taken = await uploadCloudFiles(CLOUD_ROOT, picked);
		expect(taken).toEqual([picked[0]]);
		expect(await uploadCloudFiles(CLOUD_ROOT, taken, true)).toEqual([]);
		expect(puts).toEqual(["a.md true", "b.md true", "a.md false"]);
	});
});
