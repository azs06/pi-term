import {
	decodeExactUtf8,
	SKILL_MAX_BODY_BYTES,
	SKILL_MAX_FILE_BYTES,
	SKILL_MAX_FILES,
	SKILL_MAX_TOTAL_BYTES,
	SKILL_SLUG_RE,
	validateSkillFilePath,
} from "../runner/protocol.ts";

/**
 * Persistent hybrid skills store in AgentDO SQLite (`pt_skills` + `pt_skill_files`).
 *
 * Skills are stored with their full `SKILL.md` body and any supporting files (`references/`, `scripts/`, `assets/`,
 * etc.) so they work offline (Mac asleep), in the web UI, and for dedicated agents without machine/coding-tools access.
 * Connected personal runners sync bidirectionally with `~/workspace/pi-term/skills/<slug>/` using each skill's
 * deterministic `contentHash`, base-hash preconditions, and tombstone (`deletedAt`).
 */

export const MAX_STORED_SKILLS = 100;
export const MAX_SKILL_NAME = 64;
export const MAX_SKILL_DESCRIPTION = 300;
export const MAX_SKILL_BODY_BYTES = SKILL_MAX_BODY_BYTES;
export const MAX_SKILL_FILE_BYTES = SKILL_MAX_FILE_BYTES;
export const MAX_SKILL_TOTAL_BYTES = SKILL_MAX_TOTAL_BYTES;
export const MAX_SKILL_FILES = SKILL_MAX_FILES;

export { SKILL_SLUG_RE };

export type SkillSource = "app" | "workspace" | "github" | "zip" | "agent";
export type SkillUpdater = "user" | "workspace" | "agent" | "import";

export type SkillFileMeta = {
	readonly path: string;
	readonly size: number;
	readonly sha256: string;
	readonly contentType: string;
	readonly binary: boolean;
};

export type SkillFileRecord = SkillFileMeta & {
	readonly content: Uint8Array;
};

export type SkillFileInput = {
	readonly path: string;
	readonly content: string | Uint8Array;
	readonly encoding?: "utf8" | "base64";
};

export type SkillFilePayload = {
	readonly path: string;
	readonly content: string;
	readonly encoding: "utf8" | "base64";
	readonly size: number;
	readonly sha256: string;
	readonly contentType: string;
	readonly binary: boolean;
};

export type SkillRecord = {
	readonly slug: string;
	readonly name: string;
	readonly description: string;
	readonly body: string;
	readonly files: readonly SkillFileMeta[];
	readonly shared: boolean;
	readonly source: SkillSource;
	readonly sourceUrl?: string;
	readonly contentHash: string;
	readonly updatedAt: number;
	readonly updatedBy: SkillUpdater;
	readonly deletedAt?: number;
};

export type SkillSummaryRecord = Omit<SkillRecord, "body">;

export type SkillSaveInput = {
	readonly slug: string;
	readonly name?: string;
	readonly description?: string;
	readonly body: string;
	readonly shared?: boolean;
	readonly source?: SkillSource;
	readonly sourceUrl?: string;
	readonly updatedBy?: SkillUpdater;
	readonly files?: readonly SkillFileInput[];
	readonly updatedAt?: number;
	/** If true, refuse with SkillConflictError (409) when a live skill with this slug already exists. */
	readonly createOnly?: boolean;
	/** Optimistic concurrency guard: if set, refuse with SkillConflictError (409) when the live skill's contentHash differs (or when missing if non-null). */
	readonly expectedHash?: string | null;
};

export type SkillPatchInput = {
	readonly name?: string;
	readonly description?: string;
	readonly body?: string;
	readonly shared?: boolean;
	readonly source?: SkillSource;
	readonly sourceUrl?: string | null;
	readonly updatedBy?: SkillUpdater;
	readonly files?: readonly SkillFileInput[];
	readonly upsertFiles?: readonly SkillFileInput[];
	readonly deleteFiles?: readonly string[];
	readonly updatedAt?: number;
	/** Optimistic concurrency guard: if set, refuse with SkillConflictError (409) when the current contentHash differs. */
	readonly expectedHash?: string;
};

export class SkillInputError extends Error {}
export class SkillConflictError extends Error {}

const encoder = new TextEncoder();

export function checkSlug(raw: unknown): string {
	if (typeof raw !== "string") throw new SkillInputError("skill slug must be text");
	const slug = raw.trim();
	if (!SKILL_SLUG_RE.test(slug) || slug.includes("..")) {
		throw new SkillInputError("skill slug must be 1-64 letters, digits, dots, hyphens, or underscores (no '..' or leading dot)");
	}
	return slug;
}

export function slugifyName(name: string): string {
	const cleaned = name
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[^a-z0-9]+|[-._]+$/g, "")
		.slice(0, 64);
	return cleaned && SKILL_SLUG_RE.test(cleaned) && !cleaned.includes("..") ? cleaned : "skill";
}

/** Validate a supporting file path relative to a skill folder using the shared Worker/runner validator. */
export function checkSkillFilePath(raw: unknown): string {
	const res = validateSkillFilePath(raw);
	if (!res.ok) throw new SkillInputError(res.error);
	return res.path;
}

/** Parse frontmatter `name` and `description` from SKILL.md, falling back to slug and first non-empty line. */
export function parseSkillDocument(text: string, slug: string): { readonly name: string; readonly description: string } {
	const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
	const field = (key: string): string | undefined => {
		if (!front) return undefined;
		const lines = front[1]!.split(/\r?\n/);
		for (let i = 0; i < lines.length; i++) {
			const m = lines[i]!.match(new RegExp(`^${key}:\\s*(.*)$`));
			if (!m) continue;
			const val = m[1]!.trim();
			// Handle YAML block scalars (`>` or `|`, with optional chomping `-`/`+`).
			if (/^[>|][+-]?$/.test(val)) {
				const block: string[] = [];
				for (let j = i + 1; j < lines.length; j++) {
					if (/^\s+/.test(lines[j]!)) block.push(lines[j]!.trim());
					else if (lines[j]!.trim() === "") block.push("");
					else break;
				}
				return block.join(" ").trim();
			}
			return val.replace(/^(["'])(.*)\1$/, "$2");
		}
		return undefined;
	};
	const body = front ? text.slice(front[0].length) : text;
	const firstLine =
		body
			.split(/\r?\n/)
			.map((line) => line.replace(/^#+\s*/, "").trim())
			.find((line) => line !== "") ?? "";
	const oneLine = (value: string, max: number) => value.replace(/\s+/g, " ").trim().slice(0, max);
	const name = oneLine(field("name") || slug, MAX_SKILL_NAME) || slug.slice(0, MAX_SKILL_NAME);
	const description = oneLine(field("description") || firstLine, MAX_SKILL_DESCRIPTION);
	return { name, description };
}

/**
 * Update or prepend YAML frontmatter `name` and `description` in a SKILL.md document while preserving other fields,
 * cleanly replacing multi-line YAML block scalars (`>` / `|`) without leaving orphaned indented lines.
 */
export function syncSkillFrontmatter(text: string, name: string, description: string): string {
	const safeName = yamlScalar(name.replace(/\s+/g, " ").trim().slice(0, MAX_SKILL_NAME));
	const safeDesc = yamlScalar(description.replace(/\s+/g, " ").trim().slice(0, MAX_SKILL_DESCRIPTION));
	const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n)?/);
	if (!front) {
		const body = text.replace(/^\r?\n+/, "");
		return `---\nname: ${safeName}\ndescription: ${safeDesc}\n---\n\n${body}`;
	}
	const lines = front[1]!.split(/\r?\n/);
	let hasName = false;
	let hasDesc = false;
	const updated: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const isName = /^name:\s*/.test(line);
		const isDesc = /^description:\s*/.test(line);
		if (isName || isDesc) {
			if (isName) {
				hasName = true;
				updated.push(`name: ${safeName}`);
			} else {
				hasDesc = true;
				updated.push(`description: ${safeDesc}`);
			}
			// Skip continuation lines of a previous multi-line YAML block or folded scalar.
			const val = line.replace(/^(?:name|description):\s*/, "").trim();
			if (val === "" || /^[>|][+-]?$/.test(val)) {
				while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]!) || lines[i + 1]!.trim() === "")) {
					i++;
				}
			}
			continue;
		}
		updated.push(line);
	}
	if (!hasName) updated.unshift(`name: ${safeName}`);
	if (!hasDesc) {
		const idx = updated.findIndex((line) => /^name:\s*/.test(line));
		updated.splice(idx + 1, 0, `description: ${safeDesc}`);
	}
	const rest = text.slice(front[0].length);
	return `---\n${updated.join("\n")}\n---${front[2] ?? "\n"}${rest}`;
}

function yamlScalar(value: string): string {
	if (value === "" || /[:#[\]{}&*!|>'"%@`]|^\s|\s$/.test(value)) return JSON.stringify(value);
	return value;
}

/** Returns true if `bytes` cannot round-trip losslessly as BOM-free, control-char-free UTF-8. */
export function isBinaryBytes(bytes: Uint8Array): boolean {
	return decodeExactUtf8(bytes) === undefined;
}

export function contentTypeForSkillFile(path: string, binary: boolean): string {
	const ext = path.split(".").pop()?.toLowerCase() ?? "";
	switch (ext) {
		case "md":
		case "markdown":
			return "text/markdown; charset=utf-8";
		case "json":
			return "application/json; charset=utf-8";
		case "yaml":
		case "yml":
			return "text/yaml; charset=utf-8";
		case "js":
		case "mjs":
		case "cjs":
			return "text/javascript; charset=utf-8";
		case "ts":
		case "mts":
			return "text/typescript; charset=utf-8";
		case "py":
			return "text/x-python; charset=utf-8";
		case "sh":
		case "bash":
		case "zsh":
			return "text/x-shellscript; charset=utf-8";
		case "html":
		case "htm":
			return "text/html; charset=utf-8";
		case "css":
			return "text/css; charset=utf-8";
		case "svg":
			return "image/svg+xml";
		case "png":
			return "image/png";
		case "jpg":
		case "jpeg":
			return "image/jpeg";
		case "webp":
			return "image/webp";
		case "pdf":
			return "application/pdf";
		default:
			return binary ? "application/octet-stream" : "text/plain; charset=utf-8";
	}
}

export function encodeBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunk = 0x8000;
	for (let i = 0; i < bytes.byteLength; i += chunk) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
	}
	return btoa(binary);
}

export function decodeBase64(encoded: string): Uint8Array {
	const binary = atob(encoded);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Deterministic content hash of a skill's SKILL.md body + sorted supporting files. */
export async function computeSkillHash(body: string, files: readonly Pick<SkillFileMeta, "path" | "sha256">[]): Promise<string> {
	const bodyHash = await sha256Hex(encoder.encode(body));
	const manifest = [
		`SKILL.md:${bodyHash}`,
		...[...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).map((f) => `${f.path}:${f.sha256}`),
	].join("\n");
	return sha256Hex(encoder.encode(manifest));
}

export async function normalizeSkillFiles(inputs: readonly SkillFileInput[] | undefined, bodyBytes: number): Promise<SkillFileRecord[]> {
	if (!inputs || inputs.length === 0) return [];
	if (inputs.length > MAX_SKILL_FILES) throw new SkillInputError(`a skill can have at most ${MAX_SKILL_FILES} supporting files`);
	const byPath = new Map<string, SkillFileRecord>();
	let totalBytes = bodyBytes;
	for (const input of inputs) {
		const path = checkSkillFilePath(input.path);
		let bytes: Uint8Array;
		if (input.content instanceof Uint8Array) {
			bytes = input.content;
		} else if (typeof input.content === "string") {
			if (input.encoding === "base64") {
				try {
					bytes = decodeBase64(input.content);
				} catch {
					throw new SkillInputError(`invalid base64 content for ${path}`);
				}
			} else {
				bytes = encoder.encode(input.content);
			}
		} else {
			throw new SkillInputError(`file ${path} content must be text or bytes`);
		}
		if (bytes.byteLength > MAX_SKILL_FILE_BYTES) {
			throw new SkillInputError(`file ${path} exceeds ${Math.floor(MAX_SKILL_FILE_BYTES / 1024)} KB limit`);
		}
		totalBytes += bytes.byteLength;
		if (totalBytes > MAX_SKILL_TOTAL_BYTES) {
			throw new SkillInputError(`skill total size exceeds ${Math.floor(MAX_SKILL_TOTAL_BYTES / 1024 / 1024)} MB limit`);
		}
		const binary = isBinaryBytes(bytes);
		const sha256 = await sha256Hex(bytes);
		byPath.set(path, {
			path,
			size: bytes.byteLength,
			sha256,
			contentType: contentTypeForSkillFile(path, binary),
			binary,
			content: bytes,
		});
	}
	return [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function fileRecordToPayload(file: SkillFileRecord): SkillFilePayload {
	const exact = decodeExactUtf8(file.content);
	const binary = exact === undefined;
	return {
		path: file.path,
		content: binary ? encodeBase64(file.content) : exact,
		encoding: binary ? "base64" : "utf8",
		size: file.size,
		sha256: file.sha256,
		contentType: file.contentType,
		binary,
	};
}

const SKILLS_TABLE = `
CREATE TABLE IF NOT EXISTS pt_skills (
	slug TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	description TEXT NOT NULL,
	body TEXT NOT NULL,
	files_json TEXT NOT NULL DEFAULT '[]',
	shared INTEGER NOT NULL DEFAULT 1,
	source TEXT NOT NULL DEFAULT 'app',
	source_url TEXT,
	content_hash TEXT NOT NULL,
	updated_at INTEGER NOT NULL,
	updated_by TEXT NOT NULL DEFAULT 'user',
	deleted_at INTEGER
);
`;

const SKILL_FILES_TABLE = `
CREATE TABLE IF NOT EXISTS pt_skill_files (
	slug TEXT NOT NULL,
	path TEXT NOT NULL,
	content BLOB NOT NULL,
	size INTEGER NOT NULL,
	sha256 TEXT NOT NULL,
	content_type TEXT NOT NULL,
	binary INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (slug, path)
);
`;

type SkillRow = {
	slug: string;
	name: string;
	description: string;
	body: string;
	files_json: string;
	shared: number;
	source: string;
	source_url: string | null;
	content_hash: string;
	updated_at: number;
	updated_by: string;
	deleted_at: number | null;
};

type FileRow = {
	slug: string;
	path: string;
	content: ArrayBuffer;
	size: number;
	sha256: string;
	content_type: string;
	binary: number;
};

const VALID_SOURCES = new Set<SkillSource>(["app", "workspace", "github", "zip", "agent"]);
const VALID_UPDATERS = new Set<SkillUpdater>(["user", "workspace", "agent", "import"]);

function fromRow(row: SkillRow): SkillRecord {
	let files: SkillFileMeta[];
	try {
		files = JSON.parse(row.files_json) as SkillFileMeta[];
	} catch {
		files = [];
	}
	return {
		slug: row.slug,
		name: row.name,
		description: row.description,
		body: row.body,
		files,
		shared: row.shared === 1,
		source: VALID_SOURCES.has(row.source as SkillSource) ? (row.source as SkillSource) : "app",
		...(row.source_url ? { sourceUrl: row.source_url } : {}),
		contentHash: row.content_hash,
		updatedAt: row.updated_at,
		updatedBy: VALID_UPDATERS.has(row.updated_by as SkillUpdater) ? (row.updated_by as SkillUpdater) : "user",
		...(row.deleted_at === null ? {} : { deletedAt: row.deleted_at }),
	};
}

function toUint8Array(value: ArrayBuffer | Uint8Array): Uint8Array {
	return value instanceof Uint8Array ? value : new Uint8Array(value);
}

type PreparedSkill = {
	readonly slug: string;
	readonly name: string;
	readonly description: string;
	readonly body: string;
	readonly files: readonly SkillFileRecord[];
	readonly filesMeta: readonly SkillFileMeta[];
	readonly contentHash: string;
	readonly shared?: boolean;
	readonly source?: SkillSource;
	readonly sourceUrl?: string | null;
	readonly updatedBy: SkillUpdater;
	readonly updatedAt: number;
	readonly createOnly?: boolean;
	readonly expectedHash?: string | null;
};

export class SkillsStore {
	constructor(
		private readonly storage: DurableObjectStorage,
		private readonly now: () => number = Date.now,
	) {
		storage.sql.exec(SKILLS_TABLE);
		storage.sql.exec(SKILL_FILES_TABLE);
	}

	private sql<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
		return this.storage.sql.exec<T>(query, ...bindings);
	}

	/** All live (non-deleted) skills, ordered by slug. */
	list(): SkillRecord[] {
		return this.sql<SkillRow>("SELECT * FROM pt_skills WHERE deleted_at IS NULL ORDER BY slug").toArray().map(fromRow);
	}

	/** Lightweight summaries (without full SKILL.md body) for UI & API lists. */
	listSummaries(): SkillSummaryRecord[] {
		return this.list().map(({ body: _body, ...summary }) => summary);
	}

	/** Every slug ever tracked in SQLite (live + tombstones, lowercase) for filtering legacy runner summaries. */
	allKnownSlugsLower(): Set<string> {
		return new Set(
			this.sql<Pick<SkillRow, "slug">>("SELECT slug FROM pt_skills")
				.toArray()
				.map((r) => r.slug.toLowerCase()),
		);
	}

	/** Manifest including tombstones for runner two-way sync. */
	manifest(): { readonly slug: string; readonly contentHash: string; readonly updatedAt: number; readonly deletedAt?: number }[] {
		return this.sql<Pick<SkillRow, "slug" | "content_hash" | "updated_at" | "deleted_at">>(
			"SELECT slug, content_hash, updated_at, deleted_at FROM pt_skills ORDER BY slug",
		)
			.toArray()
			.map((row) => ({
				slug: row.slug,
				contentHash: row.content_hash,
				updatedAt: row.updated_at,
				...(row.deleted_at === null ? {} : { deletedAt: row.deleted_at }),
			}));
	}

	/** Any skill row by exact slug, including tombstones. */
	getAny(slug: string): SkillRecord | undefined {
		const row = this.sql<SkillRow>("SELECT * FROM pt_skills WHERE slug = ?", slug).toArray()[0];
		return row === undefined ? undefined : fromRow(row);
	}

	/** Any skill row matching slug case-insensitively (guards case-insensitive filesystems like macOS APFS). */
	getAnyCaseInsensitive(slug: string): SkillRecord | undefined {
		const row = this.sql<SkillRow>("SELECT * FROM pt_skills WHERE lower(slug) = lower(?)", slug).toArray()[0];
		return row === undefined ? undefined : fromRow(row);
	}

	/** Live skill by slug. */
	get(slug: string): SkillRecord | undefined {
		const found = this.getAny(slug);
		return found?.deletedAt === undefined ? found : undefined;
	}

	/** Resolve a skill by exact slug or case-insensitive slug/name among a set of allowed live skills. */
	resolve(query: string, allowed?: readonly SkillRecord[]): SkillRecord | undefined {
		const needle = query.trim();
		if (!needle) return undefined;
		const pool = allowed ?? this.list();
		const lower = needle.toLowerCase();
		return (
			pool.find((s) => s.slug === needle) ??
			pool.find((s) => s.slug.toLowerCase() === lower) ??
			pool.find((s) => s.name.toLowerCase() === lower)
		);
	}

	/** Read all supporting file records for a live skill. */
	getFiles(slug: string): SkillFileRecord[] {
		return this.sql<FileRow>("SELECT * FROM pt_skill_files WHERE slug = ? ORDER BY path", slug)
			.toArray()
			.map((row) => ({
				path: row.path,
				content: toUint8Array(row.content),
				size: row.size,
				sha256: row.sha256,
				contentType: row.content_type,
				binary: row.binary === 1,
			}));
	}

	/** Read one supporting file for a live skill. */
	getFile(slug: string, path: string): SkillFileRecord | undefined {
		const safePath = checkSkillFilePath(path);
		const row = this.sql<FileRow>("SELECT * FROM pt_skill_files WHERE slug = ? AND path = ?", slug, safePath).toArray()[0];
		if (!row) return undefined;
		return {
			path: row.path,
			content: toUint8Array(row.content),
			size: row.size,
			sha256: row.sha256,
			contentType: row.content_type,
			binary: row.binary === 1,
		};
	}

	private async prepareSave(input: SkillSaveInput): Promise<PreparedSkill> {
		const slug = checkSlug(input.slug);
		if (typeof input.body !== "string") throw new SkillInputError("skill body (SKILL.md) must be text");
		let body = input.body;
		const parsed = parseSkillDocument(body, slug);
		const name = (input.name !== undefined ? input.name.replace(/\s+/g, " ").trim() : parsed.name).slice(0, MAX_SKILL_NAME) || slug;
		const description = (input.description !== undefined ? input.description.replace(/\s+/g, " ").trim() : parsed.description).slice(0, MAX_SKILL_DESCRIPTION);
		if (input.name !== undefined || input.description !== undefined) {
			body = syncSkillFrontmatter(body, name, description);
		}
		const bodyBytes = encoder.encode(body).byteLength;
		if (bodyBytes === 0) throw new SkillInputError("skill body (SKILL.md) cannot be empty");
		if (bodyBytes > MAX_SKILL_BODY_BYTES) throw new SkillInputError(`SKILL.md exceeds ${Math.floor(MAX_SKILL_BODY_BYTES / 1024)} KB limit`);

		const files = await normalizeSkillFiles(input.files, bodyBytes);
		const filesMeta: SkillFileMeta[] = files.map(({ content: _content, ...meta }) => meta);
		const contentHash = await computeSkillHash(body, filesMeta);
		return {
			slug,
			name,
			description,
			body,
			files,
			filesMeta,
			contentHash,
			shared: input.shared,
			source: input.source,
			sourceUrl: input.sourceUrl,
			updatedBy: input.updatedBy ?? "user",
			updatedAt: input.updatedAt ?? this.now(),
			createOnly: input.createOnly,
			expectedHash: input.expectedHash,
		};
	}

	/** Commit one prepared skill inside an active SQLite transaction, enforcing preconditions and case-insensitive uniqueness. */
	private writePreparedInTx(prep: PreparedSkill): void {
		const existing = this.getAny(prep.slug);
		const caseMatch = existing ?? this.getAnyCaseInsensitive(prep.slug);
		if (caseMatch !== undefined && caseMatch.slug !== prep.slug && caseMatch.deletedAt === undefined) {
			throw new SkillConflictError(`a skill named "${caseMatch.slug}" already exists (slugs cannot differ only by letter case)`);
		}
		const live = existing?.deletedAt === undefined ? existing : undefined;

		if (prep.createOnly && live !== undefined) {
			throw new SkillConflictError(`skill "${prep.slug}" already exists`);
		}
		if (prep.expectedHash !== undefined) {
			if (prep.expectedHash === null) {
				if (live !== undefined) throw new SkillConflictError(`skill "${prep.slug}" already exists on server`);
			} else if (live === undefined || live.contentHash !== prep.expectedHash) {
				throw new SkillConflictError(`skill "${prep.slug}" changed since it was last read`);
			}
		}

		// Preserve previous sharing preference (even across tombstones so a previously private skill never silently resurrects as shared).
		const shared = prep.shared ?? existing?.shared ?? true;
		const source = prep.source ?? live?.source ?? "app";
		const sourceUrl = prep.sourceUrl === null ? undefined : prep.sourceUrl !== undefined ? prep.sourceUrl : live?.sourceUrl;

		this.sql(
			`INSERT INTO pt_skills (slug, name, description, body, files_json, shared, source, source_url, content_hash, updated_at, updated_by, deleted_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
			 ON CONFLICT(slug) DO UPDATE SET
			   name = excluded.name,
			   description = excluded.description,
			   body = excluded.body,
			   files_json = excluded.files_json,
			   shared = excluded.shared,
			   source = excluded.source,
			   source_url = excluded.source_url,
			   content_hash = excluded.content_hash,
			   updated_at = excluded.updated_at,
			   updated_by = excluded.updated_by,
			   deleted_at = NULL`,
			prep.slug,
			prep.name,
			prep.description,
			prep.body,
			JSON.stringify(prep.filesMeta),
			shared ? 1 : 0,
			source,
			sourceUrl ?? null,
			prep.contentHash,
			prep.updatedAt,
			prep.updatedBy,
		);
		this.sql("DELETE FROM pt_skill_files WHERE slug = ?", prep.slug);
		for (const file of prep.files) {
			this.sql(
				`INSERT INTO pt_skill_files (slug, path, content, size, sha256, content_type, binary, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
				prep.slug,
				file.path,
				file.content,
				file.size,
				file.sha256,
				file.contentType,
				file.binary ? 1 : 0,
				prep.updatedAt,
			);
		}
	}

	/** Create or replace a skill atomically (all preconditions & capacity checked inside the transaction). */
	async save(input: SkillSaveInput): Promise<SkillRecord> {
		const prep = await this.prepareSave(input);
		let saved!: SkillRecord;
		this.storage.transactionSync(() => {
			const existing = this.get(prep.slug);
			if (existing === undefined && this.list().length >= MAX_STORED_SKILLS) {
				throw new SkillInputError(`at most ${MAX_STORED_SKILLS} skills can be stored`);
			}
			this.writePreparedInTx(prep);
			saved = this.get(prep.slug)!;
		});
		return saved;
	}

	/** Atomically commit multiple skills (for multi-skill imports): checks total capacity and collisions in one transaction. */
	async saveMany(inputs: readonly SkillSaveInput[]): Promise<SkillRecord[]> {
		const prepared: PreparedSkill[] = [];
		const seen = new Set<string>();
		for (const input of inputs) {
			const prep = await this.prepareSave(input);
			const lower = prep.slug.toLowerCase();
			if (seen.has(lower)) throw new SkillInputError(`duplicate target slug "${prep.slug}"`);
			seen.add(lower);
			prepared.push(prep);
		}
		const saved: SkillRecord[] = [];
		this.storage.transactionSync(() => {
			const currentLive = new Set(this.list().map((s) => s.slug));
			const netAdded = prepared.filter((p) => !currentLive.has(p.slug)).length;
			if (currentLive.size + netAdded > MAX_STORED_SKILLS) {
				throw new SkillInputError(`importing ${prepared.length} skills would exceed the limit of ${MAX_STORED_SKILLS} skills`);
			}
			for (const prep of prepared) {
				this.writePreparedInTx(prep);
				saved.push(this.get(prep.slug)!);
			}
		});
		return saved;
	}

	/** Partially update a live skill atomically (re-verifying live existence & expectedHash inside the transaction). */
	async patch(slugRaw: string, input: SkillPatchInput): Promise<SkillRecord> {
		const slug = checkSlug(slugRaw);
		const initial = this.get(slug);
		if (initial === undefined) throw new SkillInputError(`unknown skill "${slug}"`);
		if (input.expectedHash !== undefined && initial.contentHash !== input.expectedHash) {
			throw new SkillConflictError(`skill "${slug}" changed since you opened it`);
		}
		let body = input.body !== undefined ? input.body : initial.body;
		const parsed = parseSkillDocument(body, slug);
		const name =
			input.name !== undefined
				? input.name.replace(/\s+/g, " ").trim().slice(0, MAX_SKILL_NAME) || slug
				: input.body !== undefined
					? parsed.name
					: initial.name;
		const description =
			input.description !== undefined
				? input.description.replace(/\s+/g, " ").trim().slice(0, MAX_SKILL_DESCRIPTION)
				: input.body !== undefined
					? parsed.description
					: initial.description;
		if (input.name !== undefined || input.description !== undefined) {
			body = syncSkillFrontmatter(body, name, description);
		}
		const bodyBytes = encoder.encode(body).byteLength;
		if (bodyBytes === 0) throw new SkillInputError("skill body (SKILL.md) cannot be empty");
		if (bodyBytes > MAX_SKILL_BODY_BYTES) throw new SkillInputError(`SKILL.md exceeds ${Math.floor(MAX_SKILL_BODY_BYTES / 1024)} KB limit`);

		let nextFiles: SkillFileInput[];
		if (input.files !== undefined) {
			nextFiles = [...input.files];
		} else {
			const existingFiles = new Map<string, SkillFileInput>(
				this.getFiles(slug).map((f) => [f.path, { path: f.path, content: f.content }]),
			);
			for (const del of input.deleteFiles ?? []) {
				existingFiles.delete(checkSkillFilePath(del));
			}
			for (const up of input.upsertFiles ?? []) {
				existingFiles.set(checkSkillFilePath(up.path), up);
			}
			nextFiles = [...existingFiles.values()];
		}

		const files = await normalizeSkillFiles(nextFiles, bodyBytes);
		const filesMeta: SkillFileMeta[] = files.map(({ content: _content, ...meta }) => meta);
		const contentHash = await computeSkillHash(body, filesMeta);
		const updatedAt = input.updatedAt ?? this.now();
		const updatedBy = input.updatedBy ?? "user";

		let updated!: SkillRecord;
		this.storage.transactionSync(() => {
			// Re-read inside the transaction to prevent concurrent delete / overwrite race.
			const current = this.get(slug);
			if (current === undefined) throw new SkillInputError(`unknown skill "${slug}"`);
			const requiredHash = input.expectedHash ?? initial.contentHash;
			if (current.contentHash !== requiredHash) {
				throw new SkillConflictError(`skill "${slug}" changed while saving`);
			}
			const shared = input.shared ?? current.shared;
			const source = input.source ?? current.source;
			const sourceUrl = input.sourceUrl === null ? undefined : input.sourceUrl !== undefined ? input.sourceUrl : current.sourceUrl;

			this.sql(
				`UPDATE pt_skills SET
				   name = ?, description = ?, body = ?, files_json = ?, shared = ?, source = ?, source_url = ?,
				   content_hash = ?, updated_at = ?, updated_by = ?
				 WHERE slug = ? AND deleted_at IS NULL`,
				name,
				description,
				body,
				JSON.stringify(filesMeta),
				shared ? 1 : 0,
				source,
				sourceUrl ?? null,
				contentHash,
				updatedAt,
				updatedBy,
				slug,
			);
			this.sql("DELETE FROM pt_skill_files WHERE slug = ?", slug);
			for (const file of files) {
				this.sql(
					`INSERT INTO pt_skill_files (slug, path, content, size, sha256, content_type, binary, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
					slug,
					file.path,
					file.content,
					file.size,
					file.sha256,
					file.contentType,
					file.binary ? 1 : 0,
					updatedAt,
				);
			}
			updated = this.get(slug)!;
		});

		return updated;
	}

	/**
	 * Soft-delete a skill atomically: clears `body` and `pt_skill_files` so deleted content is not retained, while keeping
	 * the tombstone (`deleted_at`, `content_hash`, and previous `shared` flag) so sleeping runners clean up cleanly and a
	 * previously private skill never resurrects as shared.
	 */
	delete(slugRaw: string, expectedHash?: string): boolean {
		const slug = checkSlug(slugRaw);
		let deleted = false;
		this.storage.transactionSync(() => {
			const current = this.get(slug);
			if (current === undefined) return;
			if (expectedHash !== undefined && current.contentHash !== expectedHash) {
				throw new SkillConflictError(`skill "${slug}" changed since it was last synced`);
			}
			const now = this.now();
			this.sql(
				"UPDATE pt_skills SET body = '', files_json = '[]', deleted_at = ?, updated_at = ? WHERE slug = ?",
				now,
				now,
				slug,
			);
			this.sql("DELETE FROM pt_skill_files WHERE slug = ?", slug);
			deleted = true;
		});
		return deleted;
	}
}
