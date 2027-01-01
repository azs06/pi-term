import type { FileErrorCode, FileKind } from "@earendil-works/pi-durable/env";
import { absolute, HOME, isInside, nameOf, parentOf, ROOT, TMP } from "./paths.ts";

/**
 * The cloud workspace's files, in the SQLite of the Durable Object that holds them (do.ts). A file's bytes are a blob
 * that is replaced, never changed (but for appends by the command that made it), so what was there before stays as a version until it
 * is pruned: that is the undo. Bytes above INLINE_BYTES go to R2, streamed; the tables keep only their key.
 *
 * Every blob belongs to one node or one version. An R2 object is written down in `r2_loose` before it exists and until a
 * blob holds it, and again once none does, so one that a crash leaves over is still found and deleted (`sweep`).
 *
 * A file that comes over several calls (`extend`, then `conclude`) is written down in `arriving` until it is whole:
 * what is past INLINE_BYTES goes to R2 as it comes, as parts of one upload, and only the rest waits here, as a blob
 * of that row's.
 */

/** Files up to this stay in SQLite, in rows of CHUNK_BYTES. */
export const INLINE_BYTES = 8 * 1024 * 1024;
export const CHUNK_BYTES = 512 * 1024;
export const MAX_FILE_BYTES = 1024 * 1024 * 1024;
/** What SQLite may hold in all, versions included; the object's own limit is 10 GB. */
export const MAX_INLINE_TOTAL = 2 * 1024 * 1024 * 1024;

export const VERSIONS_EACH = 30;
export const VERSION_DAYS = 30;
const DAY_MS = 86_400_000;
/** An upload that has not been taken into a file by then failed. */
const LOOSE_MS = 3_600_000;
/** A file that comes over several calls and got no piece for this long is given up. */
const ARRIVING_MS = DAY_MS;
const MAX_LINKS = 40;
/** What R2 says of an upload that ended or was given up. */
const NO_UPLOAD = /10024|NoSuchUpload|does not exist/i;

export class StoreError extends Error {
	constructor(
		readonly code: FileErrorCode,
		message: string,
		readonly path?: string,
		/** What a shell command expects to be told, where the code alone doesn't say. */
		readonly errno?: "EEXIST" | "ENOTEMPTY" | "CONFLICT",
	) {
		super(message);
	}
}

export interface Entry {
	readonly path: string;
	readonly name: string;
	readonly kind: FileKind;
	readonly size: number;
	readonly mtimeMs: number;
	readonly mode: number;
	/** A symlink's target, as written. */
	readonly target?: string;
}

export interface Version {
	readonly id: number;
	readonly path: string;
	readonly size: number;
	/** When it was replaced or deleted, and by whom (a chat's run). */
	readonly at: number;
	readonly by: string;
	readonly how: "replaced" | "deleted";
	/** Shared by everything one command or call removed. */
	readonly batch: string;
}

export interface DeletedBatch {
	readonly batch: string;
	readonly at: number;
	readonly by: string;
	readonly count: number;
	/** Up to 3 representative paths deleted in this batch. */
	readonly sample: readonly string[];
	/** Single version id and size when count === 1. */
	readonly id?: number;
	readonly size?: number;
}

export interface ByteRange {
	readonly offset: number;
	readonly length: number;
}

export interface Writer {
	readonly by: string;
	readonly batch: string;
	/** Whether the command this is for was stopped: what it is still sending is then not kept. */
	readonly ended?: () => boolean;
}

type Arriving = { id: string; taken: number; size: number; tail: number | null; key: string | null; upload: string | null; parts: string; done: number };
type Row = { path: string; kind: FileKind; size: number; mtime: number; mode: number; blob: number | null; target: string | null };
export type Bucket = Pick<R2Bucket, "get" | "head" | "put" | "delete" | "createMultipartUpload" | "resumeMultipartUpload">;
export type Content = Uint8Array | ReadableStream<Uint8Array>;

/** Children of a folder sort between `folder/` and `folder0`: "0" follows "/". */
const below = (folder: string): [string, string] => (folder === "/" ? ["/", "0"] : [`${folder}/`, `${folder}0`]);

const entryOf = (row: Row): Entry => ({
	path: row.path,
	name: nameOf(row.path),
	kind: row.kind,
	size: row.size,
	mtimeMs: row.mtime,
	mode: row.mode,
	...(row.target !== null && { target: row.target }),
});

export class FileStore {
	private readonly sql: SqlStorage;

	constructor(
		private readonly storage: DurableObjectStorage,
		private readonly bucket: Bucket | undefined,
		/** This workspace's folder in the bucket. */
		private readonly prefix: string,
		private readonly now: () => number = Date.now,
	) {
		this.sql = storage.sql;
		storage.transactionSync(() => {
			this.sql.exec(`
				CREATE TABLE IF NOT EXISTS nodes (path TEXT PRIMARY KEY, parent TEXT NOT NULL, kind TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL, mode INTEGER NOT NULL, blob INTEGER, target TEXT, placed INTEGER NOT NULL) WITHOUT ROWID;
				CREATE INDEX IF NOT EXISTS nodes_parent ON nodes (parent, path);
				CREATE TABLE IF NOT EXISTS blobs (id INTEGER PRIMARY KEY AUTOINCREMENT, size INTEGER NOT NULL, batch TEXT NOT NULL, r2 TEXT);
				CREATE TABLE IF NOT EXISTS chunks (blob INTEGER NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (blob, n)) WITHOUT ROWID;
				CREATE TABLE IF NOT EXISTS versions (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, blob INTEGER NOT NULL, size INTEGER NOT NULL, mode INTEGER NOT NULL, at INTEGER NOT NULL, by TEXT NOT NULL, how TEXT NOT NULL, batch TEXT NOT NULL);
				CREATE INDEX IF NOT EXISTS versions_path ON versions (path, id);
				CREATE INDEX IF NOT EXISTS versions_batch ON versions (batch);
				CREATE TABLE IF NOT EXISTS r2_loose (key TEXT PRIMARY KEY, due INTEGER NOT NULL, upload TEXT) WITHOUT ROWID;
				CREATE TABLE IF NOT EXISTS arriving (id TEXT PRIMARY KEY, taken INTEGER NOT NULL, size INTEGER NOT NULL, tail INTEGER, key TEXT, upload TEXT, parts TEXT NOT NULL, done INTEGER NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;
			`);
			for (const folder of ["/", "/home", HOME, ROOT, TMP]) this.sql.exec("INSERT OR IGNORE INTO nodes VALUES (?, ?, 'directory', 0, ?, 493, NULL, NULL, ?)", folder, folder === "/" ? "" : parentOf(folder), this.now(), this.now());
		});
	}

	// ---- Looking up

	private row(path: string): Row | undefined {
		return this.sql.exec<Row>("SELECT path, kind, size, mtime, mode, blob, target FROM nodes WHERE path = ?", path).toArray()[0];
	}

	/** Where `path` leads once the links in it are followed; with `last` false, a link at its end is itself. */
	resolve(path: string, last = true, passed?: (link: Entry) => void): string {
		if (this.sql.exec("SELECT 1 FROM nodes WHERE kind = 'symlink' LIMIT 1").toArray().length === 0) return absolute(path, "/");
		let rest = path.split("/").filter(Boolean);
		let at = "";
		for (let links = 0; rest.length > 0; ) {
			const next = rest[0]!;
			rest = rest.slice(1);
			if (next === "..") {
				at = at.slice(0, Math.max(0, at.lastIndexOf("/")));
				continue;
			}
			if (next === ".") continue;
			const here = `${at}/${next}`;
			const node = rest.length > 0 || last ? this.row(here) : undefined;
			if (node?.kind !== "symlink") {
				at = here;
				continue;
			}
			passed?.(entryOf(node));
			if (++links > MAX_LINKS) throw new StoreError("invalid", `${path}: too many symbolic links`, path);
			if (node.target!.startsWith("/")) at = "";
			rest = [...node.target!.split("/").filter(Boolean), ...rest];
		}
		return at || "/";
	}

	private need(path: string, last = true): Row {
		const row = this.row(this.resolve(path, last));
		if (row !== undefined) return row;
		// A path through a file is a different mistake from one that isn't there.
		for (let up = parentOf(path); up !== "/"; up = parentOf(up)) if (this.row(this.resolve(up))?.kind === "file") throw new StoreError("not_directory", `${up} is not a folder`, path);
		throw new StoreError("not_found", `No such file or folder: ${path}`, path);
	}

	private needFile(path: string): Row {
		const row = this.need(path);
		if (row.kind === "directory") throw new StoreError("is_directory", `${path} is a folder`, path);
		return row;
	}

	stat(path: string, follow = true): Entry {
		return entryOf(this.need(path, follow));
	}

	exists(path: string): boolean {
		try {
			return this.row(this.resolve(path)) !== undefined;
		} catch (error) {
			// Links that lead round in a circle lead to nothing.
			if (error instanceof StoreError) return false;
			throw error;
		}
	}

	/** What is at exactly this path, links not followed. */
	at(path: string): { entry: Entry; blob: number | null } | undefined {
		const row = this.row(path);
		return row && { entry: entryOf(row), blob: row.blob };
	}

	/** Changes made together or, if `work` throws, not at all. */
	together<T>(work: () => T): T {
		return this.storage.transactionSync(work);
	}

	list(path: string): Entry[] {
		const folder = this.need(path);
		if (folder.kind !== "directory") throw new StoreError("not_directory", `${path} is not a folder`, path);
		return this.sql.exec<Row>("SELECT path, kind, size, mtime, mode, blob, target FROM nodes WHERE parent = ? ORDER BY path", folder.path).toArray().map(entryOf);
	}

	/** Everything below a folder, parents first, as far as `most` entries; `after`: those past that path, to go on from. */
	tree(path: string, most: number, after?: string): Entry[] {
		const folder = this.need(path);
		if (folder.kind !== "directory") throw new StoreError("not_directory", `${path} is not a folder`, path);
		const [from, to] = below(folder.path);
		return this.sql.exec<Row>("SELECT path, kind, size, mtime, mode, blob, target FROM nodes WHERE path > ? AND path < ? ORDER BY path LIMIT ?", after !== undefined && after > from ? after : from, to, most).toArray().map(entryOf);
	}

	// ---- Reading

	/** A file as it is now: its bytes stay readable by the blob (`readBlob`) if the path then names another. */
	open(path: string, noFollow = false): { entry: Entry; blob: number } {
		if (noFollow && this.need(path, false).kind === "symlink") throw new StoreError("invalid", `${path} is a symbolic link`, path);
		const row = this.needFile(path);
		return { entry: entryOf(row), blob: row.blob! };
	}

	async readBlob(blob: number, offset: number, length: number): Promise<Uint8Array> {
		const [held] = this.sql.exec<{ size: number; r2: string | null }>("SELECT size, r2 FROM blobs WHERE id = ?", blob).toArray();
		if (held === undefined) throw new StoreError("not_found", "The file was replaced or deleted since it was opened; open it again.");
		const start = Math.min(offset, held.size);
		const end = Math.min(offset + length, held.size);
		if (end <= start) return new Uint8Array(0);
		if (held.r2 !== null) {
			const object = await this.bucket?.get(held.r2, { range: { offset: start, length: end - start } });
			if (object === undefined || object === null) throw new StoreError("unknown", "The file's bytes are missing from storage.");
			return new Uint8Array(await object.arrayBuffer());
		}
		const bytes = new Uint8Array(end - start);
		const first = Math.floor(start / CHUNK_BYTES);
		for (const { n, data } of this.sql.exec<{ n: number; data: ArrayBuffer }>("SELECT n, data FROM chunks WHERE blob = ? AND n BETWEEN ? AND ?", blob, first, Math.floor((end - 1) / CHUNK_BYTES))) {
			const from = Math.max(0, start - n * CHUNK_BYTES);
			bytes.set(new Uint8Array(data).subarray(from, Math.min(data.byteLength, end - n * CHUNK_BYTES)), n * CHUNK_BYTES + from - start);
		}
		return bytes;
	}

	/** A blob's bytes in order, a piece at a time, clamped to `size` (never past the opened entry's size). */
	async *pieces(blob: number, size: number, range?: ByteRange): AsyncGenerator<Uint8Array> {
		const { start, end } = clampRange(size, range);
		for (let at = start; at < end; at += INLINE_BYTES) yield await this.readBlob(blob, at, Math.min(INLINE_BYTES, end - at));
	}

	async stream(blob: number, size: number, range?: ByteRange): Promise<ReadableStream<Uint8Array>> {
		const { start, end } = clampRange(size, range);
		const [held] = this.sql.exec<{ r2: string | null }>("SELECT r2 FROM blobs WHERE id = ?", blob).toArray();
		if (held === undefined) throw new StoreError("not_found", "The file was replaced or deleted since it was opened; open it again.");
		const count = end - start;
		if (count <= 0) {
			return new ReadableStream<Uint8Array>({
				start(controller) {
					controller.close();
				},
			});
		}
		if (held.r2 !== null) {
			const object = await this.bucket?.get(held.r2, { range: { offset: start, length: count } });
			if (object === undefined || object === null) throw new StoreError("unknown", "The file's bytes are missing from storage.");
			return object.body;
		}
		return streamOf(this.pieces(blob, size, { offset: start, length: count }));
	}

	// ---- Writing

	/** The folder `path` goes in, made if `parents`. */
	private makeRoom(path: string, parents: boolean): void {
		if (!isInside(path, HOME) && !isInside(path, TMP)) throw new StoreError("permission_denied", `${path} is outside the home folder and /tmp`, path);
		const folder = parentOf(path);
		const row = this.row(folder);
		if (row?.kind === "directory") return;
		if (row !== undefined) throw new StoreError("not_directory", `${folder} is not a folder`, path);
		if (!parents) throw new StoreError("not_found", `No such folder: ${folder}`, path);
		this.makeRoom(folder, true);
		this.insert({ path: folder, kind: "directory", size: 0, mtime: this.now(), mode: 0o755, blob: null, target: null });
	}

	private insert(row: Row): void {
		this.sql.exec("INSERT OR REPLACE INTO nodes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", row.path, parentOf(row.path), row.kind, row.size, row.mtime, row.mode, row.blob, row.target, this.now());
	}

	private newBlob(size: number, batch: string, r2: string | null): number {
		return this.sql.exec<{ id: number }>("INSERT INTO blobs (size, batch, r2) VALUES (?, ?, ?) RETURNING id", size, batch, r2).one().id;
	}

	private putChunks(blob: number, bytes: Uint8Array): void {
		for (let n = 0; n * CHUNK_BYTES < bytes.byteLength; n++) this.sql.exec("INSERT INTO chunks VALUES (?, ?, ?)", blob, n, bytes.slice(n * CHUNK_BYTES, (n + 1) * CHUNK_BYTES));
	}

	/** Checks a file may be written at `path`, and says where its links lead. */
	private target(path: string, parents: boolean): string {
		const real = this.resolve(path);
		if (this.row(real)?.kind === "directory") throw new StoreError("is_directory", `${path} is a folder`, path);
		if (!parents) this.makeRoom(real, false);
		return real;
	}

	async write(path: string, content: Content, writer: Writer, options: { parents?: boolean; exclusive?: boolean; expected?: { readonly mtimeMs: number; readonly size: number }; within?: string } = {}): Promise<void> {
		const parents = options.parents === true;
		const check = () => {
			if (writer.ended?.() === true) throw new StoreError("aborted", "The command was stopped", path);
			if (options.exclusive === true && this.row(this.resolve(path, false)) !== undefined) throw new StoreError("invalid", `${path} already exists`, path, "EEXIST");
			if (options.expected !== undefined) {
				const current = this.row(this.resolve(path));
				if (current === undefined || current.kind !== "file" || current.mtime !== options.expected.mtimeMs || current.size !== options.expected.size) {
					throw new StoreError("invalid", `${path} changed since it was opened`, path, "CONFLICT");
				}
			}
			// Checked again once all of it has arrived: a link can be made meanwhile.
			if (options.within !== undefined && !isInside(this.resolve(path), options.within)) throw new StoreError("permission_denied", `${path} leads outside ${options.within}`, path);
			return this.target(path, parents);
		};
		check();
		const held = content instanceof Uint8Array ? content : await this.receive(content, path);
		if (held instanceof Uint8Array && held.byteLength <= INLINE_BYTES) {
			this.storage.transactionSync(() => {
				this.roomFor(held.byteLength);
				const blob = this.newBlob(held.byteLength, writer.batch, null);
				this.putChunks(blob, held);
				this.place(check(), blob, held.byteLength, writer, parents);
			});
			return;
		}
		const stored = held instanceof Uint8Array ? await this.upload(async (key) => ((await this.bucket!.put(key, held)), held.byteLength)) : held;
		this.storage.transactionSync(() => {
			const blob = this.newBlob(stored.size, writer.batch, stored.key);
			// From its due time on it is `sweep`'s, which may be deleting it.
			if (this.sql.exec("DELETE FROM r2_loose WHERE key = ? AND due > ? RETURNING key", stored.key, this.now()).toArray().length === 0) throw new StoreError("unknown", `${path} took too long to arrive`, path);
			this.place(check(), blob, stored.size, writer, parents);
		});
	}

	/** A stream's bytes if they are few, else the R2 object they went to. */
	private async receive(stream: ReadableStream<Uint8Array>, path: string): Promise<Uint8Array | { key: string; size: number }> {
		const reader = stream.getReader();
		const first: Uint8Array[] = [];
		let size = 0;
		let done = false;
		while (!done && size <= INLINE_BYTES) {
			const next = await reader.read();
			if (next.done) done = true;
			else {
				first.push(next.value);
				size += next.value.byteLength;
			}
		}
		if (done) return joined(first, size);
		// R2 takes a stream of known length only, so a longer one goes up in parts of a size that fits in memory.
		return this.upload(async (key) => {
			const upload = await this.bucket!.createMultipartUpload(key);
			// Deleting the key wouldn't delete the parts of an upload that never ended.
			this.sql.exec("UPDATE r2_loose SET upload = ? WHERE key = ?", upload.uploadId, key);
			try {
				const parts: R2UploadedPart[] = [];
				let held = first;
				let holding = size;
				for (;;) {
					if (holding >= INLINE_BYTES || (done && holding > 0)) {
						const bytes = joined(held, holding);
						// All parts but the last must be the same size.
						const part = done && bytes.byteLength <= INLINE_BYTES ? bytes : bytes.subarray(0, INLINE_BYTES);
						parts.push(await upload.uploadPart(parts.length + 1, part));
						held = part.byteLength < bytes.byteLength ? [bytes.slice(part.byteLength)] : [];
						holding = bytes.byteLength - part.byteLength;
						continue;
					}
					if (done) break;
					const next = await reader.read();
					if (next.done) {
						done = true;
						continue;
					}
					held.push(next.value);
					holding += next.value.byteLength;
					size += next.value.byteLength;
					if (size > MAX_FILE_BYTES) throw new StoreError("invalid", `${path} is larger than a workspace file may be (1 GB)`, path);
				}
				await upload.complete(parts);
				return size;
			} catch (error) {
				await Promise.allSettled([upload.abort(), reader.cancel(error)]);
				throw error;
			}
		});
	}

	private async upload(send: (key: string) => Promise<number>): Promise<{ key: string; size: number }> {
		if (this.bucket === undefined) throw new StoreError("not_supported", "Files this large need file storage (R2), which is not set up here.");
		const key = `${this.prefix}${crypto.randomUUID()}`;
		this.sql.exec("INSERT INTO r2_loose VALUES (?, ?, NULL)", key, this.now() + LOOSE_MS);
		return { key, size: await send(key) };
	}

	private roomFor(bytes: number): void {
		if (this.sql.databaseSize + bytes > MAX_INLINE_TOTAL) throw new StoreError("unknown", "The cloud workspace is full (2 GB). Delete files it no longer needs.");
	}

	private place(path: string, blob: number, size: number, writer: Writer, parents: boolean): void {
		const before = this.row(path);
		if (before === undefined) this.makeRoom(path, parents);
		else this.retire(before, writer, "replaced");
		this.insert({ path, kind: "file", size, mtime: this.now(), mode: before?.mode ?? 0o644, blob, target: null });
	}

	/** A file's bytes leave its path: kept as a version, but for scratch files. */
	private retire(row: Row, writer: Writer, how: Version["how"]): void {
		if (row.blob === null) return;
		if (isInside(row.path, TMP)) return this.dropBlob(row.blob);
		this.sql.exec("INSERT INTO versions (path, blob, size, mode, at, by, how, batch) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", row.path, row.blob, row.size, row.mode, this.now(), writer.by, how, writer.batch);
		const old = this.sql.exec<{ id: number; blob: number }>("SELECT id, blob FROM versions WHERE path = ? ORDER BY id DESC LIMIT -1 OFFSET ?", row.path, VERSIONS_EACH).toArray();
		for (const each of old) this.dropVersion(each);
	}

	private dropVersion(version: { id: number; blob: number }): void {
		this.sql.exec("DELETE FROM versions WHERE id = ?", version.id);
		this.dropBlob(version.blob);
	}

	private dropBlob(blob: number): void {
		const [held] = this.sql.exec<{ r2: string | null }>("DELETE FROM blobs WHERE id = ? RETURNING r2", blob).toArray();
		this.sql.exec("DELETE FROM chunks WHERE blob = ?", blob);
		if (held !== undefined && held.r2 !== null) this.sql.exec("INSERT OR REPLACE INTO r2_loose VALUES (?, ?, NULL)", held.r2, this.now());
	}

	async append(path: string, content: Content, writer: Writer, options: { parents?: boolean } = {}): Promise<void> {
		const row = this.row(this.resolve(path));
		if (row === undefined) return this.write(path, content, writer, options);
		if (row.kind === "directory") throw new StoreError("is_directory", `${path} is a folder`, path);
		if (!(content instanceof Uint8Array)) return this.write(row.path, streamOf(this.pieces(row.blob!, row.size), content), writer);
		const bytes = content;
		const size = row.size + bytes.byteLength;
		const [held] = this.sql.exec<{ batch: string; r2: string | null }>("SELECT batch, r2 FROM blobs WHERE id = ?", row.blob).toArray();
		// The same command made this content, so what was there before it is a version already.
		if (held?.r2 === null && held.batch === writer.batch && size <= INLINE_BYTES) {
			this.storage.transactionSync(() => {
				this.roomFor(bytes.byteLength);
				let n = Math.floor(row.size / CHUNK_BYTES);
				const inLast = row.size % CHUNK_BYTES;
				let from = 0;
				if (inLast > 0) {
					from = Math.min(bytes.byteLength, CHUNK_BYTES - inLast);
					const last = this.sql.exec<{ data: ArrayBuffer }>("SELECT data FROM chunks WHERE blob = ? AND n = ?", row.blob, n).one().data;
					this.sql.exec("UPDATE chunks SET data = ? WHERE blob = ? AND n = ?", joined([new Uint8Array(last), bytes.subarray(0, from)], inLast + from), row.blob, n);
					n++;
				}
				for (; from < bytes.byteLength; from += CHUNK_BYTES) this.sql.exec("INSERT INTO chunks VALUES (?, ?, ?)", row.blob, n++, bytes.slice(from, from + CHUNK_BYTES));
				this.sql.exec("UPDATE blobs SET size = ? WHERE id = ?", size, row.blob);
				this.sql.exec("UPDATE nodes SET size = ?, mtime = ? WHERE path = ?", size, this.now(), row.path);
			});
			return;
		}
		if (size <= INLINE_BYTES) return this.write(row.path, joined([await this.readBlob(row.blob!, 0, row.size), bytes], size), writer);
		return this.write(row.path, streamOf(this.pieces(row.blob!, row.size), new Blob([bytes as Uint8Array<ArrayBuffer>]).stream()), writer);
	}

	// ---- A file that comes over several calls (a restored backup's long file, src/backup/restore.ts)

	private arrivingRow(id: string): Arriving | undefined {
		return this.sql.exec<Arriving>("SELECT id, taken, size, tail, key, upload, parts, done FROM arriving WHERE id = ?", id).toArray()[0];
	}

	/**
	 * Piece `n` (from 0, in order) of the file named `id` until it is whole. One that came already is taken once, so a
	 * caller that lost an answer sends its pieces again. Nothing is at any path yet. Of the bytes, whole parts of
	 * INLINE_BYTES go to R2 at once (all parts of an upload but the last must be of one size); the rest, never more
	 * than that, waits in SQLite for the next piece.
	 */
	async extend(id: string, n: number, bytes: Uint8Array): Promise<void> {
		let row = this.arrivingRow(id);
		if (row === undefined) {
			if (n !== 0) throw new StoreError("invalid", "A piece of a file came, and none of those before it");
			this.sql.exec("INSERT INTO arriving VALUES (?, 0, 0, NULL, NULL, NULL, '[]', 0, ?)", id, this.now());
			row = this.arrivingRow(id)!;
		}
		if (n < row.taken) return;
		if (n > row.taken || row.done === 1) throw new StoreError("invalid", "A piece of a file came out of turn");
		const size = row.size + bytes.byteLength;
		if (size > MAX_FILE_BYTES) throw new StoreError("invalid", "The file is larger than a workspace file may be (1 GB)");
		const before = row.tail === null ? new Uint8Array(0) : await this.readBlob(row.tail, 0, INLINE_BYTES);
		let held = joined([before, bytes], before.byteLength + bytes.byteLength);
		const parts = JSON.parse(row.parts) as R2UploadedPart[];
		let { key, upload } = row;
		while (held.byteLength > INLINE_BYTES) {
			if (key === null || upload === null) {
				if (this.bucket === undefined) throw new StoreError("not_supported", "Files this large need file storage (R2), which is not set up here.");
				key = `${this.prefix}${crypto.randomUUID()}`;
				this.sql.exec("INSERT INTO r2_loose VALUES (?, ?, NULL)", key, this.now() + ARRIVING_MS);
				upload = (await this.bucket.createMultipartUpload(key)).uploadId;
				// Deleting the key wouldn't delete the parts of an upload that never ended.
				this.sql.exec("UPDATE r2_loose SET upload = ? WHERE key = ?", upload, key);
				this.sql.exec("UPDATE arriving SET key = ?, upload = ? WHERE id = ?", key, upload, id);
			}
			// A part sent again after a failure takes the place of the one with its number.
			parts.push(await this.bucket!.resumeMultipartUpload(key, upload).uploadPart(parts.length + 1, held.subarray(0, INLINE_BYTES)));
			held = held.subarray(INLINE_BYTES);
		}
		this.storage.transactionSync(() => {
			const now = this.arrivingRow(id);
			if (now === undefined || now.taken !== n || now.done === 1) throw new StoreError("invalid", "A piece of a file came twice at once");
			this.roomFor(Math.max(0, held.byteLength - before.byteLength));
			if (row.tail !== null) this.dropBlob(row.tail);
			let tail: number | null = null;
			if (held.byteLength > 0) {
				tail = this.newBlob(held.byteLength, "", null);
				this.putChunks(tail, held);
			}
			this.sql.exec("UPDATE arriving SET taken = ?, size = ?, tail = ?, parts = ?, at = ? WHERE id = ?", n + 1, size, tail, JSON.stringify(parts), this.now(), id);
			// The upload is the sweep's once its time has passed: each piece gives it more.
			if (key !== null) this.sql.exec("UPDATE r2_loose SET due = ? WHERE key = ?", this.now() + ARRIVING_MS, key);
		});
	}

	/** The file `id`, whole now, put at `path`. Asked again, it does nothing. */
	async conclude(id: string, path: string, writer: Writer): Promise<void> {
		const row = this.arrivingRow(id);
		if (row === undefined) throw new StoreError("invalid", `None of ${path} came`, path);
		if (row.done === 1) return;
		const tail = row.tail === null ? new Uint8Array(0) : await this.readBlob(row.tail, 0, INLINE_BYTES);
		const settle = () => {
			if (row.tail !== null) this.dropBlob(row.tail);
			this.sql.exec("UPDATE arriving SET done = 1, tail = NULL, key = NULL, upload = NULL, parts = '[]', at = ? WHERE id = ?", this.now(), id);
		};
		if (row.key === null || row.upload === null) {
			await this.write(path, tail, writer, { parents: true });
			return this.storage.transactionSync(settle);
		}
		const key = row.key;
		const upload = this.bucket!.resumeMultipartUpload(key, row.upload);
		const parts = JSON.parse(row.parts) as R2UploadedPart[];
		try {
			if (tail.byteLength > 0) parts.push(await upload.uploadPart(parts.length + 1, tail));
			await upload.complete(parts);
		} catch (error) {
			// Asked again after the upload ended and before the file was written down: the object is there, whole.
			if (!NO_UPLOAD.test(String(error)) || (await this.bucket!.head(key))?.size !== row.size) throw error;
		}
		this.storage.transactionSync(() => {
			const blob = this.newBlob(row.size, writer.batch, key);
			// From its due time on it is `sweep`'s, which may be deleting it.
			if (this.sql.exec("DELETE FROM r2_loose WHERE key = ? AND due > ? RETURNING key", key, this.now()).toArray().length === 0) throw new StoreError("unknown", `${path} took too long to arrive`, path);
			this.place(this.target(path, true), blob, row.size, writer, true);
			settle();
		});
	}

	/** Gives up the files still arriving whose name starts with `prefix`, and forgets those that arrived: nothing of them is left, here or in R2. */
	async abandon(prefix: string): Promise<void> {
		this.dropArriving(this.sql.exec<{ id: string; tail: number | null; key: string | null }>("SELECT id, tail, key FROM arriving WHERE substr(id, 1, length(?)) = ?", prefix, prefix).toArray());
		await this.sweepLoose();
	}

	private dropArriving(rows: readonly { id: string; tail: number | null; key: string | null }[]): void {
		this.storage.transactionSync(() => {
			for (const { id, tail, key } of rows) {
				if (tail !== null) this.dropBlob(tail);
				if (key !== null) this.sql.exec("UPDATE r2_loose SET due = ? WHERE key = ?", this.now(), key);
				this.sql.exec("DELETE FROM arriving WHERE id = ?", id);
			}
		});
	}

	async truncate(path: string, size: number, writer: Writer): Promise<void> {
		if (!Number.isInteger(size) || size < 0) throw new StoreError("invalid", `Not a file size: ${size}`, path);
		const row = this.needFile(path);
		if (size > INLINE_BYTES) {
			if (size > row.size) throw new StoreError("not_supported", "Growing a file past 8 MB this way is not available in the cloud workspace.", path);
			return this.write(row.path, streamOf(this.pieces(row.blob!, size)), writer);
		}
		const bytes = new Uint8Array(size);
		bytes.set(await this.readBlob(row.blob!, 0, size));
		await this.write(row.path, bytes, writer);
	}

	mkdir(path: string, options: { recursive?: boolean } = {}): void {
		const real = this.resolve(path);
		const row = this.row(real);
		if (row?.kind === "directory" && options.recursive === true) return;
		if (row !== undefined) throw new StoreError("invalid", `${path} already exists`, path, "EEXIST");
		this.storage.transactionSync(() => {
			this.makeRoom(real, options.recursive === true);
			this.insert({ path: real, kind: "directory", size: 0, mtime: this.now(), mode: 0o755, blob: null, target: null });
		});
	}

	symlink(target: string, path: string): void {
		if (target === "") throw new StoreError("not_found", "A link needs a target", path);
		const real = `${this.resolve(parentOf(path)).replace(/\/$/, "")}/${nameOf(path)}`;
		if (this.row(real) !== undefined) throw new StoreError("invalid", `${path} already exists`, path, "EEXIST");
		this.storage.transactionSync(() => {
			this.makeRoom(real, false);
			this.insert({ path: real, kind: "symlink", size: target.length, mtime: this.now(), mode: 0o777, blob: null, target });
		});
	}

	setMode(path: string, mode: number): void {
		this.sql.exec("UPDATE nodes SET mode = ? WHERE path = ?", mode & 0o7777, this.need(path).path);
	}

	setTime(path: string, mtimeMs: number): void {
		this.sql.exec("UPDATE nodes SET mtime = ? WHERE path = ?", Math.round(mtimeMs), this.need(path).path);
	}

	rename(source: string, destination: string, writer: Writer, options: { exclusive?: boolean } = {}): void {
		const row = this.need(source, false);
		const to = this.resolve(destination, false);
		if (to === row.path) return;
		this.keep(row.path);
		this.keep(to);
		if (isInside(to, row.path)) throw new StoreError("invalid", `Can't move ${source} into itself`, source);
		this.storage.transactionSync(() => {
			const there = this.row(to);
			if (there !== undefined) {
				if (options.exclusive === true) throw new StoreError("invalid", `${destination} already exists`, destination, "EEXIST");
				if (there.kind === "directory") {
					if (row.kind !== "directory") throw new StoreError("is_directory", `${destination} is a folder`, destination);
					if (this.sql.exec("SELECT 1 FROM nodes WHERE parent = ? LIMIT 1", to).toArray().length > 0) throw new StoreError("invalid", `${destination} is not empty`, destination, "ENOTEMPTY");
				} else if (row.kind === "directory") throw new StoreError("not_directory", `${destination} is not a folder`, destination);
				this.retire(there, writer, "replaced");
				this.sql.exec("DELETE FROM nodes WHERE path = ?", to);
			} else this.makeRoom(to, false);
			const [from, until] = below(row.path);
			// SQLite counts characters, where JavaScript counts an emoji as two.
			this.sql.exec("UPDATE nodes SET path = ? || substr(path, length(?) + 1), parent = ? || substr(parent, length(?) + 1), placed = ? WHERE path > ? AND path < ?", to, row.path, to, row.path, this.now(), from, until);
			this.sql.exec("UPDATE nodes SET path = ?, parent = ?, placed = ? WHERE path = ?", to, parentOf(to), this.now(), row.path);
		});
	}

	/** The folders everything else expects can't be moved or removed. */
	private keep(path: string): void {
		if (isInside(ROOT, path) || path === TMP) throw new StoreError("permission_denied", `${path} can't be moved or removed`, path);
	}

	remove(path: string, writer: Writer, options: { recursive?: boolean; force?: boolean } = {}): void {
		const real = this.resolve(path, false);
		const row = this.row(real);
		if (row === undefined) {
			if (options.force === true) return;
			this.need(path, false);
			return;
		}
		this.keep(real);
		this.storage.transactionSync(() => {
			if (row.kind === "directory") {
				const inside = this.sql.exec<Row>("SELECT path, kind, size, mtime, mode, blob, target FROM nodes WHERE path > ? AND path < ?", ...below(real)).toArray();
				if (inside.length > 0 && options.recursive !== true) throw new StoreError("invalid", `${path} is not empty`, path, "ENOTEMPTY");
				for (const each of inside) this.retire(each, writer, "deleted");
				this.sql.exec("DELETE FROM nodes WHERE path > ? AND path < ?", ...below(real));
			} else this.retire(row, writer, "deleted");
			this.sql.exec("DELETE FROM nodes WHERE path = ?", real);
		});
	}

	async copy(source: string, destination: string, writer: Writer): Promise<void> {
		const row = this.needFile(source);
		await this.write(destination, row.size <= INLINE_BYTES ? await this.readBlob(row.blob!, 0, row.size) : streamOf(this.pieces(row.blob!, row.size)), writer);
		if (writer.ended?.() !== true) this.setMode(destination, row.mode);
	}

	// ---- Undo

	/** Earlier versions, newest first: of one file, or of everything in a folder. */
	versions(path: string, most = 200): Version[] {
		return this.sql
			.exec<Record<string, string | number>>("SELECT id, path, size, at, by, how, batch FROM versions WHERE path = ? OR (path > ? AND path < ?) ORDER BY id DESC LIMIT ?", path, ...below(path), most)
			.toArray() as unknown as Version[];
	}

	/** Read one saved version's bytes for preview before restoring. */
	async readVersion(id: number, maxBytes = INLINE_BYTES): Promise<{ version: Version; bytes: Uint8Array }> {
		const [row] = this.sql
			.exec<{ id: number; path: string; blob: number; size: number; at: number; by: string; how: "replaced" | "deleted"; batch: string }>(
				"SELECT id, path, blob, size, at, by, how, batch FROM versions WHERE id = ?",
				id,
			)
			.toArray();
		if (row === undefined) throw new StoreError("not_found", "That version is no longer kept.");
		if (row.size > maxBytes) throw new StoreError("invalid", `That version is too large to read (${row.size} bytes)`, row.path);
		const bytes = await this.readBlob(row.blob, 0, row.size);
		const { blob: _blob, ...version } = row;
		return { version, bytes };
	}

	/** Deleted files grouped by command batch under `path`, newest first, excluding paths recreated since. */
	deletedBatches(path: string, most = 100): DeletedBatch[] {
		const [from, until] = below(path);
		const groups = this.sql
			.exec<{ batch: string; at: number; by: string; count: number; lastId: number }>(
				`SELECT batch, max(at) AS at, max(by) AS by, count(DISTINCT path) AS count, max(id) AS lastId
				 FROM versions
				 WHERE how = 'deleted'
				   AND (path = ? OR (path > ? AND path < ?))
				   AND NOT EXISTS (SELECT 1 FROM nodes WHERE nodes.path = versions.path)
				 GROUP BY batch
				 ORDER BY lastId DESC
				 LIMIT ?`,
				path,
				from,
				until,
				most,
			)
			.toArray();
		return groups.map(({ batch, at, by, count }) => {
			const sampleRows = this.sql
				.exec<{ path: string; id: number; size: number }>(
					`SELECT path, max(id) AS id, size
					 FROM versions
					 WHERE batch = ? AND how = 'deleted'
					   AND (path = ? OR (path > ? AND path < ?))
					   AND NOT EXISTS (SELECT 1 FROM nodes WHERE nodes.path = versions.path)
					 GROUP BY path
					 ORDER BY path
					 LIMIT 3`,
					batch,
					path,
					from,
					until,
				)
				.toArray();
			const single = count === 1 ? sampleRows[0] : undefined;
			return {
				batch,
				at,
				by,
				count,
				sample: sampleRows.map((r) => r.path),
				...(single !== undefined && { id: single.id, size: single.size }),
			};
		});
	}

	/** Put a version back at its path; what is there now becomes a version, so this can be undone too. */
	restore(id: number, writer: Writer, within?: string): string {
		return this.storage.transactionSync(() => {
			const [version] = this.sql.exec<{ path: string; blob: number; size: number; mode: number }>("SELECT path, blob, size, mode FROM versions WHERE id = ?", id).toArray();
			if (version === undefined) throw new StoreError("not_found", "That version is no longer kept.");
			if (within !== undefined && !isInside(version.path, within)) throw new StoreError("permission_denied", `${version.path} is outside ${within}`, version.path);
			const now = this.row(version.path);
			if (now?.kind === "directory") throw new StoreError("is_directory", `${version.path} is a folder now`, version.path);
			// A link has no versions, so putting the file in its place could not be undone.
			if (now?.kind === "symlink") throw new StoreError("invalid", `${version.path} is a symbolic link now: remove it first`, version.path);
			// Its blob goes back to a node before anything prunes the versions.
			this.sql.exec("DELETE FROM versions WHERE id = ?", id);
			if (now === undefined) this.makeRoom(version.path, true);
			else this.retire(now, writer, "replaced");
			// No command's own any more: the next append keeps it as a version.
			this.sql.exec("UPDATE blobs SET batch = '' WHERE id = ?", version.blob);
			this.insert({ path: version.path, kind: "file", size: version.size, mtime: this.now(), mode: version.mode, blob: version.blob, target: null });
			return version.path;
		});
	}

	/** Everything one command deleted, put back where nothing has taken its place since. */
	restoreBatch(batch: string, writer: Writer, within?: string): string[] {
		const rows = this.sql.exec<{ id: number; path: string }>("SELECT max(id) AS id, path FROM versions WHERE batch = ? AND how = 'deleted' GROUP BY path ORDER BY path", batch).toArray();
		const free = (path: string): boolean => {
			for (let up = parentOf(path); up !== "/"; up = parentOf(up)) {
				const row = this.row(up);
				if (row !== undefined) return row.kind === "directory";
			}
			return true;
		};
		return this.together(() =>
			rows
				.filter(({ path }) => (within === undefined || isInside(path, within)) && this.row(path) === undefined && free(path))
				.map(({ id }) => this.restore(id, writer, within)),
		);
	}

	// ---- Upkeep

	/** Drops versions and scratch files past their time, then R2 objects no file holds. True if some are left for later. */
	async sweep(): Promise<boolean> {
		this.storage.transactionSync(() => {
			for (const version of this.sql.exec<{ id: number; blob: number }>("SELECT id, blob FROM versions WHERE at < ?", this.now() - VERSION_DAYS * DAY_MS).toArray()) this.dropVersion(version);
			const [from, until] = below(TMP);
			for (const { path, blob } of this.sql.exec<{ path: string; blob: number | null }>("SELECT path, blob FROM nodes WHERE path > ? AND path < ? AND kind <> 'directory' AND placed < ?", from, until, this.now() - DAY_MS).toArray()) {
				if (blob !== null) this.dropBlob(blob);
				this.sql.exec("DELETE FROM nodes WHERE path = ?", path);
			}
			this.sql.exec("DELETE FROM nodes AS folder WHERE path > ? AND path < ? AND kind = 'directory' AND placed < ? AND NOT EXISTS (SELECT 1 FROM nodes WHERE parent = folder.path)", from, until, this.now() - DAY_MS);
		});
		this.dropArriving(this.sql.exec<{ id: string; tail: number | null; key: string | null }>("SELECT id, tail, key FROM arriving WHERE at < ?", this.now() - ARRIVING_MS).toArray());
		await this.sweepLoose();
		return this.sql.exec("SELECT 1 FROM r2_loose UNION ALL SELECT 1 FROM versions UNION ALL SELECT 1 FROM arriving UNION ALL SELECT 1 FROM (SELECT 1 FROM nodes WHERE parent = ? LIMIT 1) LIMIT 1", TMP).toArray().length > 0;
	}

	/** Deletes the R2 objects no file holds, and ends the uploads that never became one. */
	private async sweepLoose(): Promise<void> {
		if (this.bucket !== undefined) {
			const loose = this.sql.exec<{ key: string; upload: string | null }>("SELECT key, upload FROM r2_loose WHERE due <= ? LIMIT 1000", this.now()).toArray();
			const keys: string[] = [];
			for (const { key, upload } of loose) {
				try {
					if (upload !== null) await this.bucket.resumeMultipartUpload(key, upload).abort();
				} catch (error) {
					// One that ended, or was given up already, has nothing to abort; anything else is tried again.
					if (!NO_UPLOAD.test(String(error))) {
						this.sql.exec("UPDATE r2_loose SET due = ? WHERE key = ?", this.now() + LOOSE_MS, key);
						continue;
					}
				}
				keys.push(key);
			}
			if (keys.length > 0) {
				await this.bucket.delete(keys);
				for (const key of keys) this.sql.exec("DELETE FROM r2_loose WHERE key = ?", key);
			}
		}
	}

	usage(): { files: number; bytes: number; versionBytes: number } {
		const live = this.sql.exec<{ files: number; bytes: number | null }>("SELECT count(*) AS files, sum(size) AS bytes FROM nodes WHERE kind = 'file'").one();
		const old = this.sql.exec<{ bytes: number | null }>("SELECT sum(size) AS bytes FROM versions").one();
		return { files: live.files, bytes: live.bytes ?? 0, versionBytes: old.bytes ?? 0 };
	}
}

function clampRange(size: number, range?: ByteRange): { start: number; end: number } {
	if (range === undefined) return { start: 0, end: size };
	if (!Number.isInteger(range.offset) || !Number.isInteger(range.length) || range.offset < 0 || range.length < 0) {
		throw new StoreError("invalid", "Not a byte range");
	}
	const start = Math.min(range.offset, size);
	const end = Math.min(start + range.length, size);
	return { start, end };
}

export function joined(parts: readonly Uint8Array[], size: number): Uint8Array {
	const bytes = new Uint8Array(size);
	let at = 0;
	for (const part of parts) {
		bytes.set(part, at);
		at += part.byteLength;
	}
	return bytes;
}

export function streamOf(pieces: AsyncIterable<Uint8Array>, last?: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
	const all = (async function* () {
		yield* pieces;
		if (last !== undefined) yield* last;
	})();
	return new ReadableStream({
		pull: async (controller) => {
			const next = await all.next();
			if (next.done === true) controller.close();
			else controller.enqueue(next.value);
		},
		cancel: async () => void (await all.return()),
	});
}
