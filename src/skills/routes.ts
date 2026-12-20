import type { AgentRecord } from "../agents/agents.ts";
import { type GitHubFetchOptions, importSkillsFromGitHub, importSkillsFromZip, type ParsedImportSkill } from "./import.ts";
import {
	checkSkillFilePath,
	checkSlug,
	decodeBase64,
	fileRecordToPayload,
	SkillConflictError,
	type SkillFileInput,
	SkillInputError,
	type SkillPatchInput,
	type SkillRecord,
	type SkillSaveInput,
	type SkillsStore,
} from "./store.ts";
import { MAX_ZIP_COMPRESSED_BYTES } from "./zip.ts";

export type SkillsRouteDeps = {
	readonly store: SkillsStore;
	readonly agents: () => readonly AgentRecord[];
	readonly workspace: () => string;
	readonly connectedRunners: () => number;
	readonly onChanged: (exceptRunnerId?: string) => void;
	readonly onDeleted?: (slug: string) => void;
	readonly githubOptions?: (url: string) => Promise<GitHubFetchOptions> | GitHubFetchOptions;
};

const fail = (error: unknown, status = error instanceof SkillConflictError ? 409 : error instanceof SkillInputError ? 400 : 500) =>
	Response.json({ error: error instanceof Error ? error.message : String(error) }, { status });

function skillDetailResponse(store: SkillsStore, record: SkillRecord, agents: readonly AgentRecord[]) {
	const files = store.getFiles(record.slug).map(fileRecordToPayload);
	const assignedAgents = agents
		.filter((a) => a.skillMode === "selected" && (a.skills ?? []).includes(record.slug))
		.map((a) => ({ id: a.id, name: a.name }));
	return { ...record, files, assignedAgents };
}

function checkZipRequestSize(request: Request, multiplier = 1): void {
	const raw = request.headers.get("content-length");
	if (raw === null) return;
	const len = Number(raw);
	const max = Math.ceil(MAX_ZIP_COMPRESSED_BYTES * multiplier) + 256 * 1024;
	if (Number.isFinite(len) && len > max) {
		throw new SkillInputError(`Upload exceeds ${Math.floor(MAX_ZIP_COMPRESSED_BYTES / 1024 / 1024)} MB ZIP limit`);
	}
}

async function readZipUpload(request: Request): Promise<{ bytes: Uint8Array; filename?: string; meta?: Record<string, unknown> }> {
	const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
	if (contentType.includes("multipart/form-data")) {
		checkZipRequestSize(request, 1.15);
		const form = await request.formData();
		const file = form.get("file");
		if (!file || typeof file === "string") throw new SkillInputError("Select a .zip file to upload");
		if (file.size > MAX_ZIP_COMPRESSED_BYTES) {
			throw new SkillInputError(`ZIP archive exceeds ${Math.floor(MAX_ZIP_COMPRESSED_BYTES / 1024 / 1024)} MB limit`);
		}
		const bytes = new Uint8Array(await file.arrayBuffer());
		const metaRaw = form.get("meta");
		let meta: Record<string, unknown> | undefined;
		if (typeof metaRaw === "string" && metaRaw.trim() !== "") {
			try {
				meta = JSON.parse(metaRaw) as Record<string, unknown>;
			} catch {
				throw new SkillInputError("Invalid import options JSON");
			}
		}
		return { bytes, filename: file.name, meta };
	}
	if (contentType.includes("application/json")) {
		checkZipRequestSize(request, 1.4);
		const json = (await request.json().catch(() => ({}))) as Record<string, unknown>;
		if (typeof json.zipBase64 === "string") {
			if (json.zipBase64.length > Math.ceil((MAX_ZIP_COMPRESSED_BYTES * 4) / 3) + 16) {
				throw new SkillInputError(`ZIP archive exceeds ${Math.floor(MAX_ZIP_COMPRESSED_BYTES / 1024 / 1024)} MB limit`);
			}
			let bytes: Uint8Array;
			try {
				bytes = decodeBase64(json.zipBase64);
			} catch {
				throw new SkillInputError("Invalid base64 ZIP data");
			}
			return { bytes, filename: typeof json.filename === "string" ? json.filename : undefined, meta: json };
		}
		throw new SkillInputError("Expected url or ZIP file");
	}
	checkZipRequestSize(request, 1);
	const bytes = new Uint8Array(await request.arrayBuffer());
	return { bytes };
}

function safeDownloadFilename(name: string): string {
	return name.replace(/["\\\r\n\u0000-\u001f\u007f]/g, "_").slice(0, 120) || "file";
}

function safeDecode(segment: string): string {
	try {
		return decodeURIComponent(segment);
	} catch {
		throw new SkillInputError("Invalid percent-encoding in URL");
	}
}

/** Authenticated app routes under `/skills`. */
export async function skillsRoute(request: Request, url: URL, deps: SkillsRouteDeps): Promise<Response> {
	const rest = url.pathname.slice("/skills".length);
	try {
		if (rest === "" || rest === "/") {
			if (request.method === "GET") {
				const agents = deps.agents();
				const skills = deps.store.listSummaries().map((s) => ({
					...s,
					assignedAgents: agents
						.filter((a) => a.skillMode === "selected" && (a.skills ?? []).includes(s.slug))
						.map((a) => ({ id: a.id, name: a.name })),
				}));
				return Response.json({
					skills,
					workspace: deps.workspace(),
					connectedRunners: deps.connectedRunners(),
				});
			}
			if (request.method === "POST") {
				const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
				const saved = await deps.store.save({
					slug: String(body.slug ?? ""),
					...(typeof body.name === "string" ? { name: body.name } : {}),
					...(typeof body.description === "string" ? { description: body.description } : {}),
					body: typeof body.body === "string" ? body.body : "",
					...(typeof body.shared === "boolean" ? { shared: body.shared } : {}),
					...(Array.isArray(body.files) ? { files: body.files as SkillFileInput[] } : {}),
					source: "app",
					updatedBy: "user",
					createOnly: true,
				});
				deps.onChanged();
				return Response.json({ skill: skillDetailResponse(deps.store, saved, deps.agents()) }, { status: 201 });
			}
			return fail("not found", 404);
		}

		// Import preview & commit (GitHub URL or .zip upload)
		if (rest === "/import/preview" && request.method === "POST") {
			const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
			let source: "github" | "zip";
			let sourceUrl: string | undefined;
			let commitSha: string | undefined;
			let candidates: ParsedImportSkill[];

			if (contentType.includes("application/json")) {
				const json = (await request.json().catch(() => ({}))) as Record<string, unknown>;
				if (typeof json.url === "string" && json.url.trim() !== "") {
					source = "github";
					const opts = deps.githubOptions ? await deps.githubOptions(json.url) : {};
					const imported = await importSkillsFromGitHub(json.url, opts);
					sourceUrl = imported.target.canonicalUrl;
					commitSha = imported.commitSha;
					candidates = imported.skills;
				} else if (typeof json.zipBase64 === "string") {
					source = "zip";
					if (json.zipBase64.length > Math.ceil((MAX_ZIP_COMPRESSED_BYTES * 4) / 3) + 16) {
						throw new SkillInputError(`ZIP archive exceeds ${Math.floor(MAX_ZIP_COMPRESSED_BYTES / 1024 / 1024)} MB limit`);
					}
					let bytes: Uint8Array;
					try {
						bytes = decodeBase64(json.zipBase64);
					} catch {
						throw new SkillInputError("Invalid base64 ZIP data");
					}
					candidates = await importSkillsFromZip(bytes, typeof json.filename === "string" ? json.filename : undefined);
				} else {
					throw new SkillInputError("Provide a GitHub url or a .zip file");
				}
			} else {
				source = "zip";
				const { bytes, filename } = await readZipUpload(request);
				candidates = await importSkillsFromZip(bytes, filename);
			}

			return Response.json({
				source,
				...(sourceUrl ? { url: sourceUrl } : {}),
				...(commitSha ? { commitSha } : {}),
				skills: candidates.map((c) => ({
					rootPath: c.rootPath,
					slug: c.slug,
					name: c.name,
					description: c.description,
					body: c.body,
					contentHash: c.contentHash,
					fileSummaries: c.fileSummaries,
					hasScripts: c.hasScripts,
					...(c.sourceUrl ? { sourceUrl: c.sourceUrl } : {}),
					...(c.skippedFiles ? { skippedFiles: c.skippedFiles } : {}),
					exists: deps.store.get(c.slug) !== undefined,
				})),
			});
		}

		if (rest === "/import" && request.method === "POST") {
			const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
			let source: "github" | "zip";
			let candidates: ParsedImportSkill[];
			let meta: Record<string, unknown> = {};

			if (contentType.includes("application/json")) {
				const json = (await request.json().catch(() => ({}))) as Record<string, unknown>;
				meta = json;
				if (typeof json.url === "string" && json.url.trim() !== "") {
					source = "github";
					const opts = deps.githubOptions ? await deps.githubOptions(json.url) : {};
					const commitSha = typeof json.commitSha === "string" && /^[0-9a-f]{40}$/i.test(json.commitSha) ? json.commitSha : undefined;
					candidates = (await importSkillsFromGitHub(json.url, { ...opts, ...(commitSha ? { commitSha } : {}) })).skills;
				} else if (typeof json.zipBase64 === "string") {
					source = "zip";
					if (json.zipBase64.length > Math.ceil((MAX_ZIP_COMPRESSED_BYTES * 4) / 3) + 16) {
						throw new SkillInputError(`ZIP archive exceeds ${Math.floor(MAX_ZIP_COMPRESSED_BYTES / 1024 / 1024)} MB limit`);
					}
					let bytes: Uint8Array;
					try {
						bytes = decodeBase64(json.zipBase64);
					} catch {
						throw new SkillInputError("Invalid base64 ZIP data");
					}
					candidates = await importSkillsFromZip(bytes, typeof json.filename === "string" ? json.filename : undefined);
				} else {
					throw new SkillInputError("Provide a GitHub url or a .zip file");
				}
			} else {
				source = "zip";
				const uploaded = await readZipUpload(request);
				meta = uploaded.meta ?? {};
				candidates = await importSkillsFromZip(uploaded.bytes, uploaded.filename);
			}

			const defaultShared = typeof meta.shared === "boolean" ? meta.shared : true;
			const defaultOverwrite = meta.overwrite === true;
			const requested = Array.isArray(meta.skills)
				? (meta.skills as { rootPath?: unknown; slug?: unknown; shared?: unknown; overwrite?: unknown; expectedHash?: unknown }[])
				: undefined;

			const toInstall: SkillSaveInput[] = [];
			if (requested !== undefined) {
				if (requested.length === 0) throw new SkillInputError("Select at least one skill to import");
				for (const pick of requested) {
					const found = candidates.find((c) => c.rootPath === String(pick.rootPath ?? ""));
					if (!found) throw new SkillInputError(`Skill at "${String(pick.rootPath ?? "")}" not found in package`);
					// Reject if content changed between preview and commit!
					if (typeof pick.expectedHash === "string" && pick.expectedHash !== "" && found.contentHash !== pick.expectedHash) {
						throw new SkillConflictError(`Skill "${found.name}" changed since you inspected it; inspect again before importing`);
					}
					const slug = typeof pick.slug === "string" && pick.slug.trim() !== "" ? checkSlug(pick.slug) : found.slug;
					const shared = typeof pick.shared === "boolean" ? pick.shared : defaultShared;
					const overwrite = typeof pick.overwrite === "boolean" ? pick.overwrite : defaultOverwrite;
					toInstall.push({
						slug,
						name: found.name,
						description: found.description,
						body: found.body,
						files: found.files,
						shared,
						source,
						...(source === "github" && found.sourceUrl ? { sourceUrl: found.sourceUrl } : {}),
						updatedBy: "import",
						createOnly: !overwrite,
					});
				}
			} else {
				const overrideSlug = candidates.length === 1 && typeof meta.slug === "string" && meta.slug.trim() !== "" ? checkSlug(meta.slug) : undefined;
				for (const found of candidates) {
					toInstall.push({
						slug: overrideSlug ?? found.slug,
						name: found.name,
						description: found.description,
						body: found.body,
						files: found.files,
						shared: defaultShared,
						source,
						...(source === "github" && found.sourceUrl ? { sourceUrl: found.sourceUrl } : {}),
						updatedBy: "import",
						createOnly: !defaultOverwrite,
					});
				}
			}

			// Atomic multi-skill commit: either all selected skills install (within capacity & collision checks) or none!
			const imported = await deps.store.saveMany(toInstall);
			deps.onChanged();
			return Response.json(
				{ imported: imported.map(({ body: _b, ...summary }) => summary) },
				{ status: 201 },
			);
		}

		// `/skills/:slug` or `/skills/:slug/files/*path`
		const trimmed = rest.replace(/^\/+/, "");
		const slash = trimmed.indexOf("/");
		const slug = checkSlug(safeDecode(slash === -1 ? trimmed : trimmed.slice(0, slash)));
		const tail = slash === -1 ? "" : trimmed.slice(slash + 1);

		if (tail.startsWith("files/")) {
			if (request.method !== "GET") return fail("not found", 404);
			const rawPath = tail
				.slice("files/".length)
				.split("/")
				.map(safeDecode)
				.join("/");
			const safePath = checkSkillFilePath(rawPath);
			const skill = deps.store.get(slug);
			if (!skill) return fail(`unknown skill "${slug}"`, 404);
			const file = deps.store.getFile(slug, safePath);
			if (!file) return fail(`file "${safePath}" not found`, 404);
			const unsafeInline = /html|svg|javascript/i.test(file.contentType);
			const fname = safeDownloadFilename(safePath.split("/").pop() ?? "file");
			return new Response(file.content as BodyInit, {
				headers: {
					"content-type": unsafeInline ? "text/plain; charset=utf-8" : file.contentType,
					"x-content-type-options": "nosniff",
					...(unsafeInline ? { "content-disposition": `attachment; filename="${fname}"` } : {}),
				},
			});
		}

		if (tail !== "") return fail("not found", 404);

		if (request.method === "GET") {
			const record = deps.store.get(slug);
			if (!record) return fail(`unknown skill "${slug}"`, 404);
			return Response.json({ skill: skillDetailResponse(deps.store, record, deps.agents()) });
		}

		if (request.method === "PATCH") {
			const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
			const patch: SkillPatchInput = {
				...(typeof body.name === "string" ? { name: body.name } : {}),
				...(typeof body.description === "string" ? { description: body.description } : {}),
				...(typeof body.body === "string" ? { body: body.body } : {}),
				...(typeof body.shared === "boolean" ? { shared: body.shared } : {}),
				...(Array.isArray(body.files) ? { files: body.files as SkillFileInput[] } : {}),
				...(Array.isArray(body.upsertFiles) ? { upsertFiles: body.upsertFiles as SkillFileInput[] } : {}),
				...(Array.isArray(body.deleteFiles) ? { deleteFiles: body.deleteFiles.map(String) } : {}),
				...(typeof body.expectedHash === "string" ? { expectedHash: body.expectedHash } : {}),
				updatedBy: "user",
			};
			const updated = await deps.store.patch(slug, patch);
			deps.onChanged();
			return Response.json({ skill: skillDetailResponse(deps.store, updated, deps.agents()) });
		}

		if (request.method === "DELETE") {
			const deleted = deps.store.delete(slug);
			if (!deleted) return fail(`unknown skill "${slug}"`, 404);
			deps.onDeleted?.(slug);
			deps.onChanged();
			return Response.json({ deleted: true });
		}

		return fail("not found", 404);
	} catch (error) {
		return fail(error);
	}
}

/**
 * Runner-authenticated routes under `/runner/skills` for bidirectional hybrid sync between
 * `~/workspace/pi-term/skills/<slug>/` and AgentDO SQLite. Enforces base-hash preconditions on PUT and DELETE so
 * concurrent UI or multi-machine edits are never silently overwritten.
 */
export async function runnerSkillsRoute(
	request: Request,
	url: URL,
	runnerId: string,
	store: SkillsStore,
	onChanged: (exceptRunnerId?: string) => void,
	onDeleted?: (slug: string) => void,
): Promise<Response> {
	const rest = url.pathname.slice("/runner/skills".length);
	try {
		if (rest === "" || rest === "/") {
			if (request.method === "GET") {
				return Response.json({ skills: store.manifest() });
			}
			return fail("not found", 404);
		}
		const slug = checkSlug(safeDecode(rest.replace(/^\/+/, "")));

		if (request.method === "GET") {
			const record = store.get(slug);
			if (!record) return fail(`unknown skill "${slug}"`, 404);
			const files = store.getFiles(slug).map(fileRecordToPayload);
			return Response.json({
				slug: record.slug,
				name: record.name,
				description: record.description,
				body: record.body,
				files,
				contentHash: record.contentHash,
				updatedAt: record.updatedAt,
			});
		}

		if (request.method === "PUT") {
			const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
			if (typeof body.body !== "string") return fail(new SkillInputError("body must be text"));
			const existingLive = store.get(slug);
			const existingAny = store.getAny(slug);
			const now = Date.now();
			const rawMtime = typeof body.mtime === "number" && Number.isFinite(body.mtime) ? body.mtime : now;
			const updatedAt = Math.min(rawMtime, now);
			if (existingLive && typeof body.contentHash === "string" && existingLive.contentHash === body.contentHash) {
				return Response.json({ unchanged: true, slug, contentHash: existingLive.contentHash, updatedAt: existingLive.updatedAt });
			}
			// Base-hash precondition: when the runner sends `baseHash` (or `null` for a brand-new skill), verify it inside the transaction.
			const hasBaseHash = Object.hasOwn(body, "baseHash");
			const expectedHash = hasBaseHash ? (typeof body.baseHash === "string" ? body.baseHash : null) : undefined;
			const saved = await store.save({
				slug,
				body: body.body,
				files: Array.isArray(body.files) ? (body.files as SkillFileInput[]) : [],
				// Preserve prior sharing setting even across tombstones (a previously private skill stays private!).
				shared: existingAny?.shared ?? true,
				source: existingLive?.source ?? "workspace",
				updatedBy: "workspace",
				updatedAt,
				...(expectedHash !== undefined ? { expectedHash } : {}),
			});
			onChanged(runnerId);
			return Response.json({ unchanged: false, slug: saved.slug, contentHash: saved.contentHash, updatedAt: saved.updatedAt });
		}

		if (request.method === "DELETE") {
			const lastSyncedHash = url.searchParams.get("hash") ?? "";
			if (!lastSyncedHash) {
				return Response.json({ error: "DELETE /runner/skills/:slug requires ?hash=<baseHash>" }, { status: 400 });
			}
			const existing = store.get(slug);
			if (!existing) return Response.json({ deleted: false });
			store.delete(slug, lastSyncedHash);
			onDeleted?.(slug);
			onChanged(runnerId);
			return Response.json({ deleted: true });
		}

		return fail("not found", 404);
	} catch (error) {
		return fail(error);
	}
}
