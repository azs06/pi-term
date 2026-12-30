import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker, { type Env, workspaceStub } from "../src/index.ts";
import { ROOT } from "../src/workspace/paths.ts";
import { INLINE_BYTES } from "../src/workspace/store.ts";

const TOKEN = "test-workspace-token";
const ORIGIN = "https://pi.test";

function authedEnv(extra: Partial<Env> = {}): Env {
	return { ...env, PI_TERM_TOKEN: TOKEN, ...extra } as Env;
}

function req(path: string, init: RequestInit = {}, agent?: string): Request {
	const sep = path.includes("?") ? "&" : "?";
	const url = `${ORIGIN}${path}${agent !== undefined ? `${sep}agent=${encodeURIComponent(agent)}` : ""}`;
	const headers = new Headers(init.headers);
	if (!headers.has("authorization")) headers.set("authorization", `Bearer ${TOKEN}`);
	return new Request(url, { ...init, headers });
}

describe("/workspace/* routes", () => {
	it("requires authentication and enforces the same agent name check as AgentDO", async () => {
		const testEnv = authedEnv();
		// Unauthenticated request gets 401 without touching WORKSPACE.
		const unauth = await worker.fetch(new Request(`${ORIGIN}/workspace/list?agent=made-up`), testEnv);
		expect(unauth.status).toBe(401);

		// Empty agent name is refused (404) without touching WORKSPACE.
		const untouched = {
			idFromName() {
				throw new Error("should not reach WORKSPACE");
			},
			get() {
				throw new Error("should not reach WORKSPACE");
			},
		};
		const strictEnv = authedEnv({ WORKSPACE: untouched as unknown as Env["WORKSPACE"], RUNNER_AGENTS: "known" });
		const emptyAgent = await worker.fetch(req("/workspace/list", {}, ""), strictEnv);
		expect(emptyAgent.status).toBe(404);

		// Unchecked agent lookup (same helper as agentStub) refuses unlisted agent names.
		expect(workspaceStub(strictEnv, new URL(`${ORIGIN}/workspace/list?agent=made-up`), false)).toBeUndefined();
		expect(workspaceStub(testEnv, new URL(`${ORIGIN}/workspace/list?agent=root`), false)).toBeDefined();
		expect(workspaceStub(testEnv, new URL(`${ORIGIN}/workspace/list?agent=known`), false)).toBeUndefined();
		expect(workspaceStub(authedEnv({ RUNNER_AGENTS: "known" }), new URL(`${ORIGIN}/workspace/list?agent=known`), false)).toBeDefined();

		// Different agent names get separate workspaces.
		const a = `ws-iso-a-${crypto.randomUUID()}`;
		const b = `ws-iso-b-${crypto.randomUUID()}`;
		expect((await worker.fetch(req(`/workspace/file?path=${encodeURIComponent(`${ROOT}/only-a.txt`)}`, { method: "PUT", body: "a" }, a), testEnv)).status).toBe(200);
		const listB = (await (await worker.fetch(req("/workspace/list", {}, b), testEnv)).json()) as { entries: unknown[] };
		expect(listB.entries).toEqual([]);
	});

	it("blocks cross-origin and cross-site mutations", async () => {
		const testEnv = authedEnv();
		const agent = `ws-csrf-${crypto.randomUUID()}`;
		const filePath = `${ROOT}/note.txt`;

		// Cross-origin PUT and DELETE refused.
		expect((await worker.fetch(req(`/workspace/file?path=${encodeURIComponent(filePath)}`, { method: "PUT", headers: { origin: "https://evil.example" }, body: "x" }, agent), testEnv)).status).toBe(403);
		expect((await worker.fetch(req(`/workspace/file?path=${encodeURIComponent(filePath)}`, { method: "PUT", headers: { "sec-fetch-site": "cross-site" }, body: "x" }, agent), testEnv)).status).toBe(403);
		expect((await worker.fetch(req(`/workspace/file?path=${encodeURIComponent(filePath)}`, { method: "DELETE", headers: { origin: "https://evil.example" } }, agent), testEnv)).status).toBe(403);

		// POST requires JSON + same-origin.
		expect((await worker.fetch(req("/workspace/mkdir", { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify({ path: `${ROOT}/d` }) }, agent), testEnv)).status).toBe(403);
		expect((await worker.fetch(req("/workspace/mkdir", { method: "POST", headers: { "content-type": "application/json", origin: "https://evil.example" }, body: JSON.stringify({ path: `${ROOT}/d` }) }, agent), testEnv)).status).toBe(403);
		expect((await worker.fetch(req("/workspace/rename", { method: "POST", headers: { "content-type": "application/json", "sec-fetch-site": "same-site" }, body: JSON.stringify({ from: filePath, to: `${ROOT}/b` }) }, agent), testEnv)).status).toBe(403);

		// Same-origin succeeds.
		expect(
			(
				await worker.fetch(
					req(`/workspace/file?path=${encodeURIComponent(filePath)}`, { method: "PUT", headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" }, body: "ok" }, agent),
					testEnv,
				)
			).status,
		).toBe(200);
	});

	it("confines paths to ~/workspace, enforces size/binary limits, and rejects >95 MB uploads", async () => {
		const testEnv = authedEnv();
		const agent = `ws-bounds-${crypto.randomUUID()}`;

		expect((await worker.fetch(req(`/workspace/list?path=${encodeURIComponent("/tmp")}`, {}, agent), testEnv)).status).toBe(403);
		expect((await worker.fetch(req(`/workspace/file?path=${encodeURIComponent("/home/pi/secret.txt")}`, { method: "PUT", body: "x" }, agent), testEnv)).status).toBe(403);
		expect((await worker.fetch(req(`/workspace/file?path=${encodeURIComponent(`${ROOT}/../escape.txt`)}`, { method: "PUT", body: "x" }, agent), testEnv)).status).toBe(403);

		// Symlink pointing outside ~/workspace cannot be read via /read or /raw.
		const stub = env.WORKSPACE!.get(env.WORKSPACE!.idFromName(agent));
		await stub.write("/tmp/outside.txt", new TextEncoder().encode("secret"), { by: "test", batch: "b" });
		expect((await worker.fetch(req(`/workspace/read?path=${encodeURIComponent("/tmp/outside.txt")}`, {}, agent), testEnv)).status).toBe(403);
		expect((await worker.fetch(req(`/workspace/raw?path=${encodeURIComponent("/tmp/outside.txt")}`, {}, agent), testEnv)).status).toBe(403);

		// Binary file refused by /read (415) but downloadable via /raw.
		const binPath = `${ROOT}/bin.dat`;
		expect((await worker.fetch(req(`/workspace/file?path=${encodeURIComponent(binPath)}`, { method: "PUT", body: new Uint8Array([1, 0, 2, 3]) }, agent), testEnv)).status).toBe(200);
		expect((await worker.fetch(req(`/workspace/read?path=${encodeURIComponent(binPath)}`, {}, agent), testEnv)).status).toBe(415);

		// Oversized text file (>512 KB) refused by /read (413).
		const bigText = `${ROOT}/huge.txt`;
		expect((await worker.fetch(req(`/workspace/file?path=${encodeURIComponent(bigText)}`, { method: "PUT", body: "a".repeat(600 * 1024) }, agent), testEnv)).status).toBe(200);
		expect((await worker.fetch(req(`/workspace/read?path=${encodeURIComponent(bigText)}`, {}, agent), testEnv)).status).toBe(413);

		// Upload >95 MB refused immediately with 413 and one short line.
		const tooLarge = await worker.fetch(
			req(`/workspace/file?path=${encodeURIComponent(`${ROOT}/gig.bin`)}`, { method: "PUT", headers: { "content-length": String(96 * 1024 * 1024) }, body: "x" }, agent),
			testEnv,
		);
		expect(tooLarge.status).toBe(413);
		expect(await tooLarge.json()).toEqual({ error: "Files up to 95 MB only." });
	});

	it("handles CRUD, conflict-checked saves (409), streaming R2 ranges, and undo/restore-batch", async () => {
		const testEnv = authedEnv();
		const agent = `ws-crud-${crypto.randomUUID()}`;
		const stub = env.WORKSPACE!.get(env.WORKSPACE!.idFromName(agent));

		// Create folder & exclusive file.
		expect(
			(await worker.fetch(req("/workspace/mkdir", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: `${ROOT}/docs` }) }, agent), testEnv)).status,
		).toBe(200);
		const docPath = `${ROOT}/docs/plan.md`;
		const created = await worker.fetch(req(`/workspace/file?path=${encodeURIComponent(docPath)}&exclusive=1`, { method: "PUT", body: "# Plan\nv1" }, agent), testEnv);
		expect(created.status).toBe(200);
		// Second exclusive create conflicts (409).
		expect((await worker.fetch(req(`/workspace/file?path=${encodeURIComponent(docPath)}&exclusive=1`, { method: "PUT", body: "dup" }, agent), testEnv)).status).toBe(409);

		// Read returns text + size + mtimeMs.
		const read1 = (await (await worker.fetch(req(`/workspace/read?path=${encodeURIComponent(docPath)}`, {}, agent), testEnv)).json()) as { text: string; size: number; mtimeMs: number };
		expect(read1.text).toBe("# Plan\nv1");

		// Agent edits meanwhile directly in WorkspaceDO.
		await stub.write(docPath, new TextEncoder().encode("# Plan\nagent-edit"), { by: "agent", batch: "agent-1" });

		// User's stale save gets 409 and does not overwrite agent's edit.
		const conflict = await worker.fetch(
			req(
				`/workspace/file?path=${encodeURIComponent(docPath)}`,
				{ method: "PUT", headers: { "x-expected-mtime": String(read1.mtimeMs), "x-expected-size": String(read1.size) }, body: "# Plan\nuser-stale" },
				agent,
			),
			testEnv,
		);
		expect(conflict.status).toBe(409);
		expect(await conflict.json()).toMatchObject({ code: "CONFLICT" });
		const stillAgent = (await (await worker.fetch(req(`/workspace/read?path=${encodeURIComponent(docPath)}`, {}, agent), testEnv)).json()) as { text: string };
		expect(stillAgent.text).toBe("# Plan\nagent-edit");

		// Explicit overwrite (without expected headers) succeeds and saves agent-edit into History.
		const saved = await worker.fetch(req(`/workspace/file?path=${encodeURIComponent(docPath)}`, { method: "PUT", body: "# Plan\nuser-final" }, agent), testEnv);
		expect(saved.status).toBe(200);

		// Saving over a file that was deleted (even along with its parent folder) answers 409; Overwrite recreates it.
		const gonePath = `${ROOT}/ephemeral/draft.md`;
		expect(
			(await worker.fetch(req(`/workspace/file?path=${encodeURIComponent(gonePath)}&parents=1`, { method: "PUT", body: "initial" }, agent), testEnv)).status,
		).toBe(200);
		const goneRead = (await (await worker.fetch(req(`/workspace/read?path=${encodeURIComponent(gonePath)}`, {}, agent), testEnv)).json()) as { size: number; mtimeMs: number };
		expect((await worker.fetch(req(`/workspace/file?path=${encodeURIComponent(`${ROOT}/ephemeral`)}&recursive=1`, { method: "DELETE" }, agent), testEnv)).status).toBe(200);
		const delConflict = await worker.fetch(
			req(
				`/workspace/file?path=${encodeURIComponent(gonePath)}`,
				{ method: "PUT", headers: { "x-expected-mtime": String(goneRead.mtimeMs), "x-expected-size": String(goneRead.size) }, body: "recreated" },
				agent,
			),
			testEnv,
		);
		expect(delConflict.status).toBe(409);
		expect(await delConflict.json()).toMatchObject({ code: "CONFLICT" });
		const recreated = await worker.fetch(req(`/workspace/file?path=${encodeURIComponent(gonePath)}&parents=1`, { method: "PUT", body: "recreated" }, agent), testEnv);
		expect(recreated.status).toBe(200);
		expect(((await (await worker.fetch(req(`/workspace/read?path=${encodeURIComponent(gonePath)}`, {}, agent), testEnv)).json()) as { text: string }).text).toBe("recreated");

		// Versions list & version preview & restore.
		const versionsRes = (await (await worker.fetch(req(`/workspace/versions?path=${encodeURIComponent(docPath)}`, {}, agent), testEnv)).json()) as { versions: { id: number; by: string }[] };
		expect(versionsRes.versions.length).toBe(2);
		const previewRes = (await (await worker.fetch(req(`/workspace/version?id=${versionsRes.versions[0]!.id}`, {}, agent), testEnv)).json()) as { text: string };
		expect(previewRes.text).toBe("# Plan\nagent-edit");

		expect(
			(
				await worker.fetch(
					req("/workspace/restore", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: versionsRes.versions[0]!.id }) }, agent),
					testEnv,
				)
			).status,
		).toBe(200);
		expect(((await (await worker.fetch(req(`/workspace/read?path=${encodeURIComponent(docPath)}`, {}, agent), testEnv)).json()) as { text: string }).text).toBe("# Plan\nagent-edit");

		// Rename & delete & restore-batch.
		const renamedPath = `${ROOT}/docs/renamed.md`;
		expect(
			(
				await worker.fetch(
					req("/workspace/rename", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from: docPath, to: renamedPath }) }, agent),
					testEnv,
				)
			).status,
		).toBe(200);

		const delRes = (await (await worker.fetch(req(`/workspace/file?path=${encodeURIComponent(renamedPath)}`, { method: "DELETE" }, agent), testEnv)).json()) as { deleted: boolean; batch: string };
		expect(delRes.deleted).toBe(true);

		const deletedList = (await (await worker.fetch(req("/workspace/deleted", {}, agent), testEnv)).json()) as { batches: { batch: string; count: number; sample: string[] }[] };
		expect(deletedList.batches).toHaveLength(1);
		expect(deletedList.batches[0]).toMatchObject({ batch: delRes.batch, count: 1, sample: [renamedPath] });

		expect(
			(
				await worker.fetch(
					req("/workspace/restore-batch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ batch: delRes.batch }) }, agent),
					testEnv,
				)
			).status,
		).toBe(200);
		expect(((await (await worker.fetch(req(`/workspace/read?path=${encodeURIComponent(renamedPath)}`, {}, agent), testEnv)).json()) as { text: string }).text).toBe("# Plan\nagent-edit");

		// Large >8 MB R2-backed file streams via /raw with Range (206), ETag (304), HEAD, and sandboxed CSP.
		const big = new Uint8Array(INLINE_BYTES + 1024).map((_, i) => i % 251);
		const bigPath = `${ROOT}/video.mp4`;
		await stub.write(bigPath, new Blob([big]).stream(), { by: "agent", batch: "b-big" });

		const head = await worker.fetch(req(`/workspace/raw?path=${encodeURIComponent(bigPath)}`, { method: "HEAD" }, agent), testEnv);
		expect(head.status).toBe(200);
		expect(head.headers.get("content-length")).toBe(String(big.byteLength));
		expect(head.headers.get("accept-ranges")).toBe("bytes");
		expect(head.headers.get("content-security-policy")).toContain("sandbox");
		const etag = head.headers.get("etag")!;

		const notMod = await worker.fetch(req(`/workspace/raw?path=${encodeURIComponent(bigPath)}`, { headers: { "if-none-match": etag } }, agent), testEnv);
		expect(notMod.status).toBe(304);

		const partial = await worker.fetch(
			req(`/workspace/raw?path=${encodeURIComponent(bigPath)}`, { headers: { range: `bytes=${INLINE_BYTES - 8}-${INLINE_BYTES + 15}` } }, agent),
			testEnv,
		);
		expect(partial.status).toBe(206);
		expect(partial.headers.get("content-range")).toBe(`bytes ${INLINE_BYTES - 8}-${INLINE_BYTES + 15}/${big.byteLength}`);
		expect(new Uint8Array(await partial.arrayBuffer())).toEqual(big.slice(INLINE_BYTES - 8, INLINE_BYTES + 16));

		// Uploaded HTML forces attachment + sandbox CSP.
		const htmlPath = `${ROOT}/page.html`;
		await stub.write(htmlPath, new TextEncoder().encode("<script>alert(1)</script>"), { by: "user", batch: "b-html" });
		const htmlRaw = await worker.fetch(req(`/workspace/raw?path=${encodeURIComponent(htmlPath)}`, {}, agent), testEnv);
		expect(htmlRaw.status).toBe(200);
		expect(htmlRaw.headers.get("content-disposition")).toContain("attachment");
		expect(htmlRaw.headers.get("content-security-policy")).toContain("sandbox");
	});

	it("never follows a link out of ~/workspace, nor renames over something there", async () => {
		const testEnv = authedEnv();
		const agent = `ws-links-${crypto.randomUUID()}`;
		const stub = env.WORKSPACE!.get(env.WORKSPACE!.idFromName(agent));
		const writer = { by: "agent", batch: "b" };
		const bytes = (text: string) => new TextEncoder().encode(text);
		await stub.write("/tmp/away/keep.txt", bytes("keep"), writer, { parents: true });
		for (const name of ["a.md", "b.md"]) await stub.write(`${ROOT}/${name}`, bytes(name), writer);
		await runInDurableObject(stub, (instance) => (instance as unknown as { store: { symlink(target: string, path: string): void } }).store.symlink("/tmp/away", `${ROOT}/l`));
		const at = (path: string) => `path=${encodeURIComponent(`${ROOT}/${path}`)}`;
		const send = async (path: string, init?: RequestInit) => (await worker.fetch(req(path, init, agent), testEnv)).status;
		const post = (path: string, body: unknown) => send(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

		expect(await send(`/workspace/list?${at("l")}`)).toBe(403);
		expect(await send(`/workspace/file?${at("l/new.txt")}`, { method: "PUT", body: "x" })).toBe(403);
		expect(await send(`/workspace/file?${at("l/keep.txt")}`, { method: "DELETE" })).toBe(403);
		// A folder that becomes such a link while the upload is still arriving.
		await stub.mkdir(`${ROOT}/up`, false);
		let first = true;
		const slow = new ReadableStream<Uint8Array>({
			async pull(controller) {
				if (!first) return controller.close();
				first = false;
				// Past the check made before anything arrives.
				await new Promise((resolve) => setTimeout(resolve, 300));
				await stub.remove(`${ROOT}/up`, writer);
				await runInDurableObject(stub, (instance) => (instance as unknown as { store: { symlink(target: string, path: string): void } }).store.symlink("/tmp/away", `${ROOT}/up`));
				controller.enqueue(bytes("x"));
			},
		});
		expect(await send(`/workspace/file?${at("up/late.txt")}`, { method: "PUT", body: slow })).toBe(403);
		expect((await stub.stat("/tmp/away/late.txt")).ok).toBe(false);
		expect(await post("/workspace/mkdir", { path: `${ROOT}/l/d` })).toBe(403);
		expect(await post("/workspace/rename", { from: `${ROOT}/a.md`, to: `${ROOT}/l/a.md` })).toBe(403);
		expect(await post("/workspace/rename", { from: `${ROOT}/l/keep.txt`, to: `${ROOT}/k.txt` })).toBe(403);
		expect((await stub.stat("/tmp/away/keep.txt")).ok).toBe(true);

		expect(await post("/workspace/rename", { from: `${ROOT}/a.md`, to: `${ROOT}/b.md` })).toBe(409);
		expect(await (await worker.fetch(req(`/workspace/read?${at("b.md")}`, {}, agent), testEnv)).json()).toMatchObject({ text: "b.md" });
		// The link itself can go.
		expect(await send(`/workspace/file?${at("l")}`, { method: "DELETE" })).toBe(200);
	});
});
